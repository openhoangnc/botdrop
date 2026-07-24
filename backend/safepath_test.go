package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// canonRoot returns an EvalSymlinks-canonicalized temp dir, matching how the
// server canonicalizes --root at startup. On macOS t.TempDir() lives under
// /var/folders -> /private/var/folders, so this step is essential or every
// containment check would compare against the wrong prefix.
func canonRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("EvalSymlinks(root): %v", err)
	}
	return root
}

func mustWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestResolveWithin(t *testing.T) {
	root := canonRoot(t)

	// Build a small tree inside root.
	mustWrite(t, filepath.Join(root, "a.txt"), "hello")
	mustWrite(t, filepath.Join(root, "sub", "b.txt"), "world")
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}

	// An "evil" tree OUTSIDE root, plus a symlink from inside root to it.
	outside, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(outside, "secret.txt"), "TOP SECRET")
	// symlink: root/escape -> outside
	if err := os.Symlink(outside, filepath.Join(root, "escape")); err != nil {
		t.Fatal(err)
	}
	// symlink: root/sub/up -> root/sub/../.. (a link that climbs out lexically
	// only after resolution)
	if err := os.Symlink(outside, filepath.Join(root, "sub", "toevil")); err != nil {
		t.Fatal(err)
	}

	// A sibling dir sharing a string prefix with root, to exercise the
	// "/root-evil vs /root/" guard. t.TempDir() names are unique, so craft a
	// deliberate sibling.
	sibling := root + "-evil"
	if err := os.MkdirAll(sibling, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(sibling) })

	tests := []struct {
		name    string
		rel     string
		wantErr error  // nil means success
		wantAbs string // expected resolved path when wantErr == nil
	}{
		// --- happy paths ---
		{"root itself (empty)", "", nil, root},
		{"root itself (dot)", ".", nil, root},
		{"file at root", "a.txt", nil, filepath.Join(root, "a.txt")},
		{"nested file", "sub/b.txt", nil, filepath.Join(root, "sub", "b.txt")},
		{"clean redundant", "./sub/../a.txt", nil, filepath.Join(root, "a.txt")},

		// --- ../ traversal ---
		{"parent escape", "../a.txt", errOutsideRoot, ""},
		{"deep parent escape", "../../../../etc/passwd", errOutsideRoot, ""},
		// "../<rootbase>/a.txt" climbs to root's parent then re-descends by
		// root's own name — it lands back inside root, so this is legitimately
		// valid, not an escape. The containment check correctly permits it.
		{"escape then back", "../" + filepath.Base(root) + "/a.txt", nil, filepath.Join(root, "a.txt")},
		{"embedded dotdot", "sub/../../a.txt", errOutsideRoot, ""},

		// --- absolute paths (the primary input form now) ---
		{"absolute within root", filepath.Join(root, "a.txt"), nil, filepath.Join(root, "a.txt")},
		{"absolute within root nested", filepath.Join(root, "sub", "b.txt"), nil, filepath.Join(root, "sub", "b.txt")},
		{"absolute root itself", root, nil, root},
		{"absolute outside root", "/etc/passwd", errOutsideRoot, ""},
		{"absolute symlink escape", filepath.Join(root, "escape", "secret.txt"), errOutsideRoot, ""},

		// --- symlink escape ---
		{"symlink dir escape", "escape", errOutsideRoot, ""},
		{"symlink file escape", "escape/secret.txt", errOutsideRoot, ""},
		{"nested symlink escape", "sub/toevil/secret.txt", errOutsideRoot, ""},

		// --- null bytes ---
		{"null byte", "a\x00.txt", errBadPath, ""},
		{"null byte in dir", "sub\x00/b.txt", errBadPath, ""},

		// --- sibling prefix guard ---
		{"sibling prefix via absolute", "/../" + filepath.Base(sibling), errOutsideRoot, ""},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := resolveWithin(root, tc.rel)

			if tc.wantErr != nil {
				if err != tc.wantErr {
					t.Fatalf("rel=%q: got err %v, want %v (path=%q)", tc.rel, err, tc.wantErr, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("rel=%q: unexpected error %v", tc.rel, err)
			}
			if got != tc.wantAbs {
				t.Fatalf("rel=%q: got %q, want %q", tc.rel, got, tc.wantAbs)
			}
			// Belt-and-suspenders: whatever we return must be within root.
			if !isWithin(root, got) {
				t.Fatalf("rel=%q: resolved %q escaped root %q", tc.rel, got, root)
			}
		})
	}
}

func TestIsWithin(t *testing.T) {
	sep := string(filepath.Separator)
	root := sep + "root"
	tests := []struct {
		child string
		want  bool
	}{
		{sep + "root", true},
		{sep + "root" + sep + "sub", true},
		{sep + "root" + sep + "a" + sep + "b", true},
		{sep + "root-evil", false}, // sibling prefix
		{sep + "root-evil" + sep + "x", false},
		{sep + "rootx", false},
		{sep + "other", false},
		{sep, false},
	}
	for _, tc := range tests {
		if got := isWithin(root, tc.child); got != tc.want {
			t.Errorf("isWithin(%q, %q) = %v, want %v", root, tc.child, got, tc.want)
		}
	}
}

func TestResolveWithinNotFound(t *testing.T) {
	root := canonRoot(t)
	_, err := resolveWithin(root, "does-not-exist.txt")
	if err == nil || !os.IsNotExist(err) {
		t.Fatalf("expected not-exist error, got %v", err)
	}
	// A missing path must never be reported as errOutsideRoot for legit
	// in-root names — otherwise we'd give a confusing 403 for a real 404.
	if strings.Contains(err.Error(), "escape") {
		t.Fatalf("missing in-root file wrongly flagged as escape: %v", err)
	}
}
