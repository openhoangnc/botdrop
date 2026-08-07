package main

import (
	"crypto/subtle"
	"encoding/json"
	"log"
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
	// automation advertises (via /health) that the operator started the daemon
	// with --automation, i.e. that page scripts may drive filebridge through
	// window.filebridge after unlocking with the token.
	//
	// NOTE: this flag is an ADVERTISEMENT, not an enforcement point. The daemon
	// serves /file to the extension either way — it has to, because the manual
	// picker needs it. The gate that actually keeps page scripts out lives in
	// the extension, which only exposes window.filebridge when this is true.
	// The daemon's job here is to make the operator's intent unambiguous and to
	// log what gets read while the looser mode is on.
	automation bool
	// idle is the configured inactivity window, reported by /health so a client
	// can tell how long it has before the daemon stops itself.
	idle time.Duration
	// startedAt is used only for /health's uptime field.
	startedAt time.Time
	// token is the CANONICAL bearer token (digits only) required on every
	// request. It is a short, OTP-style secret (see generateToken); incoming
	// tokens are normalized to digits before comparison, so "123-456",
	// "123456" and "123 456" all match.
	token string
	// limiter throttles brute-force guessing of the short token.
	limiter *failLimiter
	// lastActive holds the UnixNano of the last *browsing* request (/stat or
	// /file). Availability probes (/health) deliberately do NOT update it, so
	// the idle-shutdown timer reflects real use, not the extension's polling.
	lastActive atomic.Int64
	// shutdownCh is closed by handleShutdown to request a graceful stop; main's
	// waiter goroutine then calls httpSrv.Shutdown. shutdownOnce makes repeated
	// /shutdown calls (or a race with idle shutdown) harmless.
	shutdownOnce sync.Once
	shutdownCh   chan struct{}
}

// newServer wires a Server with a sensibly-configured brute-force limiter.
func newServer(root, token string) *Server {
	s := &Server{
		root:       root,
		token:      token,
		limiter:    &failLimiter{max: 10, window: time.Minute},
		shutdownCh: make(chan struct{}),
		idle:       defaultIdleTimeout,
		startedAt:  time.Now(),
	}
	s.touch() // start the idle clock at launch
	return s
}

// touch records browsing activity now.
func (s *Server) touch() { s.lastActive.Store(time.Now().UnixNano()) }

// lastActivity returns the time of the last browsing request.
func (s *Server) lastActivity() time.Time { return time.Unix(0, s.lastActive.Load()) }

// shutdownRequested returns a channel that is closed when a shutdown has been
// requested (via /shutdown). main waits on it to stop the server.
func (s *Server) shutdownRequested() <-chan struct{} { return s.shutdownCh }

// requestShutdown signals main to stop the server. Idempotent.
func (s *Server) requestShutdown() { s.shutdownOnce.Do(func() { close(s.shutdownCh) }) }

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

// routes wires up the handlers behind the auth gate.
//
// There is deliberately NO CORS handling: the only client is the extension's
// service worker, whose fetches are authorized by the extension's
// host_permissions for 127.0.0.1 and are therefore NOT subject to browser CORS
// checks. Nothing else should be talking to this daemon.
func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/stat", s.handleStat)
	mux.HandleFunc("/list", s.handleList)
	mux.HandleFunc("/file", s.handleFile)
	mux.HandleFunc("/shutdown", s.handleShutdown)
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
	// idleRemaining lets a caller see how close the daemon is to stopping itself
	// without having to keep its own clock.
	remaining := s.idle - time.Since(s.lastActivity())
	if remaining < 0 {
		remaining = 0
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"root":          s.root,
		"version":       version,
		"automation":    s.automation,
		"idleSeconds":   int(s.idle.Seconds()),
		"idleRemaining": int(remaining.Seconds()),
		"uptimeSeconds": int(time.Since(s.startedAt).Seconds()),
	})
}

// maxListEntries caps a single /list response. A directory with more entries
// than this is truncated rather than refused, and the response says so — the
// caller is picking a file to attach, not mirroring a filesystem.
const maxListEntries = 2000

// handleList returns the immediate children of a directory inside root. It
// exists so an automation client can discover files without shelling out; the
// manual picker does not use it. Deliberately NOT recursive, and gated by the
// same auth and containment rules as every other path-taking endpoint.
func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.touch()
	q := r.URL.Query()
	path := q.Get("path") // may be absolute or relative to root; "" means root
	glob := q.Get("glob") // optional filepath.Match pattern, matched on the name

	// Reject a bad pattern up front so the caller gets 400 rather than an empty
	// listing that looks like "no matches".
	if glob != "" {
		if _, err := filepath.Match(glob, "probe"); err != nil {
			http.Error(w, "bad glob", http.StatusBadRequest)
			return
		}
	}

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
	if !info.IsDir() {
		http.Error(w, "not a directory", http.StatusBadRequest)
		return
	}

	des, err := os.ReadDir(abs)
	if err != nil {
		http.Error(w, "cannot read directory", http.StatusInternalServerError)
		return
	}

	entries := make([]map[string]any, 0, len(des))
	truncated := false
	for _, de := range des {
		name := de.Name()
		if glob != "" {
			ok, _ := filepath.Match(glob, name)
			if !ok {
				continue
			}
		}
		if len(entries) >= maxListEntries {
			truncated = true
			break
		}
		e := map[string]any{"name": name, "isDir": de.IsDir()}
		if fi, err := de.Info(); err == nil && !de.IsDir() {
			e["size"] = fi.Size()
		}
		entries = append(entries, e)
	}
	// os.ReadDir already returns entries sorted by filename; keep that order so
	// a caller can rely on it (the screenshot sets are numbered for exactly this).
	writeJSON(w, http.StatusOK, map[string]any{
		"dir":       abs,
		"entries":   entries,
		"truncated": truncated,
	})
}

// handleStat verifies whether a caller-supplied path exists (and whether it is
// a regular file), without transferring any bytes. It backs the picker's
// "does this file exist?" check now that directory browsing is gone.
//
// A path that resolves inside root but does not exist is NOT an error here —
// reporting existence IS the purpose — so it returns 200 with {"exists":false}.
// Only genuine access violations (outside root, malformed) are HTTP errors, so
// no existence oracle is opened for locations the caller may not probe.
func (s *Server) handleStat(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.touch()                         // real browsing activity — keeps the daemon alive
	path := r.URL.Query().Get("path") // may be absolute or relative to root

	abs, err := resolveWithin(s.root, path)
	if err != nil {
		switch {
		case err == errOutsideRoot:
			http.Error(w, "forbidden", http.StatusForbidden)
		case err == errBadPath:
			http.Error(w, "bad request", http.StatusBadRequest)
		default:
			// Missing file, dangling link, or non-dir parent inside root: the
			// path simply doesn't resolve to something that exists.
			writeJSON(w, http.StatusOK, map[string]any{"exists": false})
		}
		return
	}

	info, err := os.Stat(abs)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"exists": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"exists": true,
		"isDir":  info.IsDir(),
		"name":   filepath.Base(abs),
		"size":   info.Size(),
	})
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

	// In --automation mode a page script can cause reads without anyone typing
	// a path, so every read is echoed to stdout. That log IS the operator's
	// visibility into what the looser mode did; without it an unattended agent
	// (or a hostile tab) reads files with no trace at all.
	if s.automation {
		log.Printf("read %s (%d bytes)", abs, info.Size())
	}

	// http.ServeContent sniffs the Content-Type (extension first, then content
	// bytes), sets Content-Length, honors Range requests, and handles
	// conditional/If-Modified-Since — everything the spec asks for and more.
	http.ServeContent(w, r, filepath.Base(abs), info.ModTime(), f)
}

// handleShutdown lets the extension stop the daemon on demand instead of
// waiting out the idle timer. It is auth-gated like everything else (only a
// caller holding the token — i.e. the extension — can trigger it; web pages
// can't reach it, see the CORS note on routes). POST-only, since it changes
// state. The 200 is written BEFORE signaling so the caller sees success; the
// actual Shutdown happens in main once the response has been flushed.
func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "shuttingDown": true})
	s.requestShutdown()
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
