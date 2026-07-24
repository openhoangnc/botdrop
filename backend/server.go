package main

import (
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Server holds the immutable configuration shared by all handlers.
type Server struct {
	// root is the canonical (EvalSymlinks-applied) absolute root directory.
	// Every path the caller supplies must resolve inside this.
	root string
	// token is the CANONICAL bearer token (digits only) required on every
	// request. It is a short, OTP-style secret (see generateToken); incoming
	// tokens are normalized to digits before comparison, so "123-456",
	// "123456" and "123 456" all match.
	token string
	// limiter throttles brute-force guessing of the short token.
	limiter *failLimiter
	// lastActive holds the UnixNano of the last *browsing* request (/list or
	// /file). Availability probes (/health) deliberately do NOT update it, so
	// the idle-shutdown timer reflects real use, not the extension's polling.
	lastActive atomic.Int64
}

// newServer wires a Server with a sensibly-configured brute-force limiter.
func newServer(root, token string) *Server {
	s := &Server{
		root:    root,
		token:   token,
		limiter: &failLimiter{max: 10, window: time.Minute},
	}
	s.touch() // start the idle clock at launch
	return s
}

// touch records browsing activity now.
func (s *Server) touch() { s.lastActive.Store(time.Now().UnixNano()) }

// lastActivity returns the time of the last browsing request.
func (s *Server) lastActivity() time.Time { return time.Unix(0, s.lastActive.Load()) }

// failLimiter caps how many WRONG-token requests are honored per window. A
// 6-digit token has only a million values, so without this a local process
// could brute-force it in seconds; at 10 tries/minute a full sweep would take
// ~70 days. Requests that carry no token at all (the extension's availability
// probes) are never counted — only actual guesses are.
type failLimiter struct {
	mu      sync.Mutex
	count   int
	resetAt time.Time
	max     int
	window  time.Duration
}

// fail records one wrong-token attempt and reports whether the caller is now
// over the limit (and should be refused).
func (l *failLimiter) fail() (blocked bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.After(l.resetAt) {
		l.count = 0
		l.resetAt = now.Add(l.window)
	}
	l.count++
	return l.count > l.max
}

// success clears the failure counter so intermittent typos never accumulate
// toward a lockout for a legitimately-connected client.
func (l *failLimiter) success() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.count = 0
}

type entry struct {
	Name    string `json:"name"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"` // RFC3339
}

// routes wires up the handlers behind the auth gate.
//
// There is deliberately NO CORS handling: the only client is the extension's
// service worker, whose fetches are authorized by the extension's
// host_permissions for 127.0.0.1 and are therefore NOT subject to browser CORS
// checks. Nothing else should be talking to this daemon.
func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/list", s.handleList)
	mux.HandleFunc("/file", s.handleFile)
	return s.withAuth(mux)
}

// withAuth enforces the bearer token on every request, with brute-force
// throttling for wrong guesses.
func (s *Server) withAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		matched, provided := s.checkAuth(r)
		if matched {
			s.limiter.success()
			next.ServeHTTP(w, r)
			return
		}
		// Only actual guesses (a Bearer token that didn't match) count against
		// the limiter. A missing/blank token is just an availability probe.
		if provided && s.limiter.fail() {
			http.Error(w, "too many attempts", http.StatusTooManyRequests)
			return
		}
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	})
}

// checkAuth verifies the Authorization: Bearer <token> header in constant time.
// It returns whether the token matched and whether a non-empty token was even
// provided (so the caller can distinguish a guess from a bare probe).
func (s *Server) checkAuth(r *http.Request) (matched, provided bool) {
	const prefix = "Bearer "
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, prefix) {
		return false, false
	}
	got := normalizeToken(strings.TrimPrefix(h, prefix))
	if got == "" {
		return false, false
	}
	// Constant-time compare to avoid leaking the token via timing.
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) == 1, true
}

// normalizeToken keeps only digits, so users may type the OTP with or without
// the display hyphen ("123-456" == "123456").
func normalizeToken(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteByte(byte(r))
		}
	}
	return b.String()
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"root": s.root,
	})
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.touch()                       // real browsing activity — keeps the daemon alive
	dir := r.URL.Query().Get("dir") // empty => root itself; may be absolute

	abs, err := resolveWithin(s.root, dir)
	if err != nil {
		writeResolveError(w, err)
		return
	}

	info, err := os.Stat(abs)
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if !info.IsDir() {
		http.Error(w, "not a directory", http.StatusBadRequest)
		return
	}

	dirents, err := os.ReadDir(abs)
	if err != nil {
		http.Error(w, "cannot read directory", http.StatusInternalServerError)
		return
	}

	entries := make([]entry, 0, len(dirents))
	for _, de := range dirents {
		fi, err := de.Info()
		if err != nil {
			// Entry vanished between ReadDir and Info, or is unreadable. Skip.
			continue
		}
		entries = append(entries, entry{
			Name:    de.Name(),
			IsDir:   de.IsDir(),
			Size:    fi.Size(),
			ModTime: fi.ModTime().UTC().Format(time.RFC3339),
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{"entries": entries})
}

func (s *Server) handleFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.touch()                         // real browsing activity — keeps the daemon alive
	path := r.URL.Query().Get("path") // may be absolute

	abs, err := resolveWithin(s.root, path)
	if err != nil {
		writeResolveError(w, err)
		return
	}

	info, err := os.Stat(abs)
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if info.IsDir() {
		http.Error(w, "is a directory", http.StatusBadRequest)
		return
	}

	f, err := os.Open(abs)
	if err != nil {
		http.Error(w, "cannot open file", http.StatusInternalServerError)
		return
	}
	defer f.Close()

	// http.ServeContent sniffs the Content-Type (extension first, then content
	// bytes), sets Content-Length, honors Range requests, and handles
	// conditional/If-Modified-Since — everything the spec asks for and more.
	http.ServeContent(w, r, filepath.Base(abs), info.ModTime(), f)
}

// writeResolveError maps the sentinel errors from resolveWithin to statuses.
func writeResolveError(w http.ResponseWriter, err error) {
	switch {
	case err == errOutsideRoot:
		http.Error(w, "forbidden", http.StatusForbidden)
	case err == errBadPath:
		http.Error(w, "bad request", http.StatusBadRequest)
	case os.IsNotExist(err):
		http.Error(w, "not found", http.StatusNotFound)
	default:
		// Dangling symlink, not-a-directory parent, etc. Don't leak details.
		http.Error(w, "not found", http.StatusNotFound)
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
