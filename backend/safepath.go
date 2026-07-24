package main

import (
	"errors"
	"path/filepath"
	"strings"
)

// Sentinel errors let handlers pick the right HTTP status without leaking
// filesystem details to the caller.
var (
	// errOutsideRoot means the request resolved to a location outside --root
	// (via ../, an absolute path pointing elsewhere, or a symlink pointing
	// out). Answer 403.
	errOutsideRoot = errors.New("path escapes root")
	// errBadPath means the input was structurally invalid (e.g. a NUL byte).
	// Answer 400.
	errBadPath = errors.New("invalid path")
)

// isWithin reports whether child is root itself or lives underneath it.
//
// Both arguments MUST already be cleaned, absolute paths (as produced by
// filepath.Clean/Join and filepath.EvalSymlinks). The trailing-separator check
// is what defeats the classic sibling-prefix bug: "/root-evil" has the string
// prefix "/root" but is NOT inside "/root". Comparing against "/root/" instead
// makes that false, while "/root/sub" still matches.
func isWithin(root, child string) bool {
	if root == child {
		return true
	}
	return strings.HasPrefix(child, root+string(filepath.Separator))
}

// resolveWithin turns a caller-supplied path into a concrete, canonical
// absolute path that is guaranteed to sit inside root.
//
// The caller may pass EITHER an absolute path (e.g.
// "/Users/me/Documents/pic.png") or a path relative to root — both are
// supported. root must be the ALREADY-canonicalized root (EvalSymlinks applied
// once at startup) — on macOS the real root of, say, /tmp is /private/tmp, and
// every EvalSymlinks result below carries that prefix, so the comparison only
// holds if root is canonical too.
//
// The check is two-layered:
//
//  1. Lexical: an absolute input is Clean'd and used as-is; a relative input is
//     joined onto root. Either way "." and ".." collapse, and we
//     containment-check the lexical result BEFORE hitting the filesystem — so a
//     probe for a non-existent path outside root can't be distinguished from
//     anything else (no existence oracle).
//
//  2. Symbolic: EvalSymlinks then resolves any symlinks in the surviving path.
//     A link inside root that points outside root is only caught here, after
//     the lexical layer passed — so we containment-check a second time on the
//     fully-resolved path.
func resolveWithin(root, input string) (string, error) {
	// A NUL byte can't appear in a real filename and tends to truncate paths at
	// the syscall boundary in surprising ways. Reject outright.
	if strings.IndexByte(input, 0) >= 0 {
		return "", errBadPath
	}

	// Layer 1 — lexical.
	var candidate string
	if filepath.IsAbs(input) {
		candidate = filepath.Clean(input)
	} else {
		candidate = filepath.Join(root, input)
	}
	if !isWithin(root, candidate) {
		return "", errOutsideRoot
	}

	// Layer 2 — symbolic. EvalSymlinks requires the target to exist; /file and
	// /stat both cope (a missing target surfaces as an IsNotExist error, which
	// /stat maps to exists:false). A symlink escaping root shows up as a
	// resolved path that fails the second containment check.
	resolved, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		// Missing file, dangling/looping link, or a non-directory parent. The
		// handler maps not-exist to 404 and everything else conservatively.
		return "", err
	}
	if !isWithin(root, resolved) {
		return "", errOutsideRoot
	}
	return resolved, nil
}
