package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

const testToken = "123456" // canonical (digits only); displayed as 123-456

func newTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	root := canonRoot(t)
	mustWrite(t, filepath.Join(root, "a.txt"), "hello")
	mustWrite(t, filepath.Join(root, "sub", "b.txt"), "world")
	mustWrite(t, filepath.Join(root, "pic.png"), "\x89PNG\r\n\x1a\n....")
	return newServer(root, testToken), root
}

func do(t *testing.T, h http.Handler, method, target string, headers map[string]string) *http.Response {
	t.Helper()
	req := httptest.NewRequest(method, target, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Result()
}

func authHdr() map[string]string {
	return map[string]string{"Authorization": "Bearer " + testToken}
}

func TestAuth(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()

	tests := []struct {
		name    string
		headers map[string]string
		want    int
	}{
		{"no header", nil, http.StatusUnauthorized},
		{"wrong scheme", map[string]string{"Authorization": "Basic " + testToken}, http.StatusUnauthorized},
		{"wrong token", map[string]string{"Authorization": "Bearer 999999"}, http.StatusUnauthorized},
		{"empty token", map[string]string{"Authorization": "Bearer "}, http.StatusUnauthorized},
		{"good token (canonical)", authHdr(), http.StatusOK},
		{"good token (hyphenated)", map[string]string{"Authorization": "Bearer 123-456"}, http.StatusOK},
		{"good token (spaced)", map[string]string{"Authorization": "Bearer 123 456"}, http.StatusOK},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resp := do(t, h, http.MethodGet, "/health", tc.headers)
			if resp.StatusCode != tc.want {
				t.Fatalf("got %d, want %d", resp.StatusCode, tc.want)
			}
		})
	}
}

func TestRateLimit(t *testing.T) {
	s, _ := newTestServer(t) // limiter: max 10 / minute
	h := s.routes()
	bad := map[string]string{"Authorization": "Bearer 000000"}

	// The first 10 wrong guesses are answered 401.
	for i := 0; i < 10; i++ {
		resp := do(t, h, http.MethodGet, "/health", bad)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("guess %d: got %d, want 401", i+1, resp.StatusCode)
		}
	}
	// The next guess is over the limit -> 429.
	resp := do(t, h, http.MethodGet, "/health", bad)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("over-limit guess: got %d, want 429", resp.StatusCode)
	}
	// A VALID token is never locked out — the match short-circuits before the
	// limiter and also resets the counter.
	resp = do(t, h, http.MethodGet, "/health", authHdr())
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid token during lockout: got %d, want 200", resp.StatusCode)
	}
}

func TestRateLimitIgnoresProbes(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()
	// Tokenless availability probes must never trip the limiter, however many.
	for i := 0; i < 50; i++ {
		resp := do(t, h, http.MethodGet, "/health", nil)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("probe %d: got %d, want 401 (never 429)", i+1, resp.StatusCode)
		}
	}
}

func TestHealth(t *testing.T) {
	s, root := newTestServer(t)
	resp := do(t, s.routes(), http.MethodGet, "/health", authHdr())
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	var body struct {
		OK   bool   `json:"ok"`
		Root string `json:"root"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if !body.OK || body.Root != root {
		t.Fatalf("unexpected body %+v (root %q)", body, root)
	}
}

func TestStat(t *testing.T) {
	s, root := newTestServer(t)
	h := s.routes()

	type statBody struct {
		Exists bool   `json:"exists"`
		IsDir  bool   `json:"isDir"`
		Name   string `json:"name"`
		Size   int64  `json:"size"`
	}
	statOf := func(path string) (int, statBody) {
		resp := do(t, h, http.MethodGet, "/stat?path="+path, authHdr())
		var body statBody
		if resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode, body
	}

	// An existing file (absolute path) reports exists + size + name, not a dir.
	code, body := statOf(filepath.Join(root, "a.txt"))
	if code != http.StatusOK || !body.Exists || body.IsDir || body.Size != 5 || body.Name != "a.txt" {
		t.Fatalf("stat a.txt: code %d body %+v", code, body)
	}

	// A relative path resolves against root too.
	code, body = statOf("sub/b.txt")
	if code != http.StatusOK || !body.Exists || body.Size != 5 {
		t.Fatalf("stat sub/b.txt: code %d body %+v", code, body)
	}

	// A directory exists but is flagged isDir (the picker rejects those).
	code, body = statOf("sub")
	if code != http.StatusOK || !body.Exists || !body.IsDir {
		t.Fatalf("stat sub: code %d body %+v", code, body)
	}

	// A missing path inside root is a clean exists:false, not an error.
	code, body = statOf("nope.txt")
	if code != http.StatusOK || body.Exists {
		t.Fatalf("stat nope.txt: code %d body %+v", code, body)
	}

	// Traversal and absolute-outside-root must 403 (no existence oracle).
	if code, _ := statOf("../"); code != http.StatusForbidden {
		t.Fatalf("traversal stat: got %d, want 403", code)
	}
	if code, _ := statOf("/etc/passwd"); code != http.StatusForbidden {
		t.Fatalf("absolute outside stat: got %d, want 403", code)
	}

	// A NUL byte is a malformed path -> 400.
	if code, _ := statOf("a%00.txt"); code != http.StatusBadRequest {
		t.Fatalf("null byte stat: got %d, want 400", code)
	}
}

func TestFile(t *testing.T) {
	s, root := newTestServer(t)
	h := s.routes()

	// Fetch via an ABSOLUTE path.
	resp := do(t, h, http.MethodGet, "/file?path="+filepath.Join(root, "a.txt"), authHdr())
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	if cl := resp.Header.Get("Content-Length"); cl != "5" {
		t.Fatalf("Content-Length = %q, want 5", cl)
	}
	data, _ := io.ReadAll(resp.Body)
	if string(data) != "hello" {
		t.Fatalf("body = %q", data)
	}

	// Content-Type sniffing: a .png should be detected as image/png.
	resp = do(t, h, http.MethodGet, "/file?path="+filepath.Join(root, "pic.png"), authHdr())
	if ct := resp.Header.Get("Content-Type"); ct != "image/png" {
		t.Fatalf("Content-Type = %q, want image/png", ct)
	}

	// Relative paths still work.
	resp = do(t, h, http.MethodGet, "/file?path=sub/b.txt", authHdr())
	data, _ = io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(data) != "world" {
		t.Fatalf("relative file: status %d body %q", resp.StatusCode, data)
	}
}

func TestFileSecurityStatuses(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()

	tests := []struct {
		name string
		path string
		want int
	}{
		{"traversal", "../../etc/passwd", http.StatusForbidden},
		{"absolute outside root", "/etc/passwd", http.StatusForbidden},
		{"null byte", "a%00.txt", http.StatusBadRequest}, // %00 decodes to NUL server-side
		{"missing in root", "nope.txt", http.StatusNotFound},
		{"is a directory", "sub", http.StatusBadRequest},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resp := do(t, h, http.MethodGet, "/file?path="+tc.path, authHdr())
			if resp.StatusCode != tc.want {
				t.Fatalf("path=%q got %d want %d", tc.path, resp.StatusCode, tc.want)
			}
		})
	}
}

func TestShutdown(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()

	// Wrong method is rejected and does NOT trigger a shutdown.
	if resp := do(t, h, http.MethodGet, "/shutdown", authHdr()); resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET /shutdown: got %d, want 405", resp.StatusCode)
	}
	// Unauthenticated callers can't stop the daemon.
	if resp := do(t, h, http.MethodPost, "/shutdown", nil); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth POST /shutdown: got %d, want 401", resp.StatusCode)
	}
	select {
	case <-s.shutdownRequested():
		t.Fatal("shutdown was signaled before a valid request")
	default:
	}

	// A valid POST returns 200 and signals shutdown.
	resp := do(t, h, http.MethodPost, "/shutdown", authHdr())
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /shutdown: got %d, want 200", resp.StatusCode)
	}
	select {
	case <-s.shutdownRequested():
	default:
		t.Fatal("shutdown channel was not closed after a valid request")
	}

	// A second call must be harmless (idempotent close, no panic).
	if resp := do(t, h, http.MethodPost, "/shutdown", authHdr()); resp.StatusCode != http.StatusOK {
		t.Fatalf("second POST /shutdown: got %d, want 200", resp.StatusCode)
	}
}

func TestMethodNotAllowed(t *testing.T) {
	s, root := newTestServer(t)
	resp := do(t, s.routes(), http.MethodPost, "/file?path="+filepath.Join(root, "a.txt"), authHdr())
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST /file got %d, want 405", resp.StatusCode)
	}
}

// --- /list ----------------------------------------------------------------
//
// /list exists for automation clients (window.filebridge.list), which discover
// files instead of having a human type each path. It is still bound by the same
// auth and containment rules as /stat and /file, so those are asserted here too
// rather than assumed from the other endpoints' tests.

func listBody(t *testing.T, h http.Handler, target string) map[string]any {
	t.Helper()
	resp := do(t, h, http.MethodGet, target, authHdr())
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("GET %s: got %d (%s), want 200", target, resp.StatusCode, b)
	}
	var out map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return out
}

func listNames(t *testing.T, body map[string]any) []string {
	t.Helper()
	raw, ok := body["entries"].([]any)
	if !ok {
		t.Fatalf("entries missing or wrong type: %#v", body["entries"])
	}
	names := make([]string, 0, len(raw))
	for _, e := range raw {
		m, ok := e.(map[string]any)
		if !ok {
			t.Fatalf("entry wrong type: %#v", e)
		}
		names = append(names, m["name"].(string))
	}
	return names
}

func TestListRoot(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()

	// An empty path means the root itself.
	got := listNames(t, listBody(t, h, "/list"))
	want := []string{"a.txt", "pic.png", "sub"} // os.ReadDir sorts by name
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v, want %v (order matters — callers rely on it)", got, want)
		}
	}
}

func TestListMarksDirectoriesAndSizes(t *testing.T) {
	s, _ := newTestServer(t)
	body := listBody(t, s.routes(), "/list")
	for _, e := range body["entries"].([]any) {
		m := e.(map[string]any)
		switch m["name"] {
		case "sub":
			if m["isDir"] != true {
				t.Fatalf("sub should be isDir")
			}
			if _, has := m["size"]; has {
				t.Fatalf("directories should not report a size")
			}
		case "a.txt":
			if m["isDir"] != false {
				t.Fatalf("a.txt should not be isDir")
			}
			if m["size"].(float64) != 5 { // "hello"
				t.Fatalf("a.txt size = %v, want 5", m["size"])
			}
		}
	}
}

func TestListSubdirectoryAndGlob(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()

	if got := listNames(t, listBody(t, h, "/list?path=sub")); len(got) != 1 || got[0] != "b.txt" {
		t.Fatalf("sub listing = %v, want [b.txt]", got)
	}
	if got := listNames(t, listBody(t, h, "/list?path=&glob=*.png")); len(got) != 1 || got[0] != "pic.png" {
		t.Fatalf("glob *.png = %v, want [pic.png]", got)
	}
	// A glob that matches nothing is an empty list, not an error.
	if got := listNames(t, listBody(t, h, "/list?glob=*.nope")); len(got) != 0 {
		t.Fatalf("glob *.nope = %v, want []", got)
	}
}

func TestListErrors(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()

	tests := []struct {
		name   string
		target string
		want   int
	}{
		{"a file is not a directory", "/list?path=a.txt", http.StatusBadRequest},
		{"missing directory", "/list?path=nope", http.StatusNotFound},
		{"escape via ..", "/list?path=../..", http.StatusForbidden},
		{"absolute path outside root", "/list?path=/etc", http.StatusForbidden},
		{"malformed glob", "/list?glob=%5B", http.StatusBadRequest}, // "["
		{"NUL byte", "/list?path=a%00b", http.StatusBadRequest},
		{"POST not allowed", "", http.StatusMethodNotAllowed},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			method, target := http.MethodGet, tc.target
			if target == "" {
				method, target = http.MethodPost, "/list"
			}
			resp := do(t, h, method, target, authHdr())
			if resp.StatusCode != tc.want {
				t.Fatalf("got %d, want %d", resp.StatusCode, tc.want)
			}
		})
	}
}

func TestListRequiresAuth(t *testing.T) {
	s, _ := newTestServer(t)
	resp := do(t, s.routes(), http.MethodGet, "/list", nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("got %d, want 401 — /list must not be a way around the token", resp.StatusCode)
	}
}

// --- /health --------------------------------------------------------------

func TestHealthReportsAutomationAndVersion(t *testing.T) {
	s, _ := newTestServer(t)

	// Default: automation off. The extension keys window.filebridge off this
	// field, so a wrong default silently exposes local files to every page.
	var off map[string]any
	resp := do(t, s.routes(), http.MethodGet, "/health", authHdr())
	if err := json.NewDecoder(resp.Body).Decode(&off); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if off["automation"] != false {
		t.Fatalf("automation = %v, want false by default", off["automation"])
	}
	if off["version"] != version {
		t.Fatalf("version = %v, want %q", off["version"], version)
	}
	if off["root"] != s.root {
		t.Fatalf("root = %v, want %q", off["root"], s.root)
	}

	s.automation = true
	var on map[string]any
	resp = do(t, s.routes(), http.MethodGet, "/health", authHdr())
	if err := json.NewDecoder(resp.Body).Decode(&on); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if on["automation"] != true {
		t.Fatalf("automation = %v, want true once set", on["automation"])
	}
}

// /health must stay a pure availability probe: the extension polls it every 30s
// and that must never look like activity, or the daemon never idles out.
func TestHealthDoesNotCountAsActivity(t *testing.T) {
	s, _ := newTestServer(t)
	h := s.routes()

	s.lastActive.Store(1) // pretend the last real activity was long ago
	do(t, h, http.MethodGet, "/health", authHdr())
	if s.lastActive.Load() != 1 {
		t.Fatal("/health touched the idle clock; the 30s poll would keep the daemon alive forever")
	}
	do(t, h, http.MethodGet, "/list", authHdr())
	if s.lastActive.Load() == 1 {
		t.Fatal("/list should count as browsing activity")
	}
}
