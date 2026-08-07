package main

import (
	"context"
	"crypto/rand"
	"flag"
	"fmt"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// port is fixed. The extension hardcodes the same value, so there is nothing to
// configure on either side.
const port = 8765

// version is reported by /health so a client can tell whether the daemon it
// found is new enough to have the endpoint it wants (e.g. /list, automation).
const version = "0.2.0"

// defaultIdleTimeout is how long the daemon runs without any browsing request
// (/stat or /file) before shutting itself down. Availability probes (/health)
// don't count. Override for testing with FILEBRIDGE_IDLE (e.g. "5s").
const defaultIdleTimeout = 10 * time.Minute

func main() {
	rootFlag := flag.String("root", "", "directory to expose (required); paths are resolved inside this")
	automationFlag := flag.Bool("automation", false,
		"let page scripts drive filebridge via window.filebridge (after unlocking with the token). "+
			"Off by default: without it, only the typed-path picker can attach files.")
	tokenFlag := flag.String("token", "",
		"pin the token (4-12 digits) instead of minting a random one, so the extension stays "+
			"connected across restarts. Anyone who knows it can read --root; prefer the random default.")
	flag.Parse()

	if *rootFlag == "" {
		fmt.Fprintln(os.Stderr, "error: --root is required")
		flag.Usage()
		os.Exit(2)
	}

	// Canonicalize the root ONCE. filepath.Abs makes it absolute; EvalSymlinks
	// resolves any symlinks in the path itself (on macOS, /tmp -> /private/tmp
	// and friends). Every later containment check compares against this.
	rootAbs, err := filepath.Abs(*rootFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: cannot resolve --root: %v\n", err)
		os.Exit(1)
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: --root does not exist or is unreadable: %v\n", err)
		os.Exit(1)
	}
	info, err := os.Stat(rootReal)
	if err != nil || !info.IsDir() {
		fmt.Fprintf(os.Stderr, "error: --root is not a directory: %s\n", rootReal)
		os.Exit(1)
	}

	var token string
	if *tokenFlag != "" {
		// The wire comparison normalizes to digits, so a token containing
		// anything else could never match — reject it here rather than let the
		// user discover it as a permanent "unauthorized".
		token = normalizeToken(*tokenFlag)
		if token != *tokenFlag || len(token) < 4 || len(token) > 12 {
			fmt.Fprintln(os.Stderr, "error: --token must be 4-12 digits, nothing else")
			os.Exit(2)
		}
	} else {
		token, err = generateToken()
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: cannot generate token: %v\n", err)
			os.Exit(1)
		}
	}

	srv := newServer(rootReal, token)
	srv.automation = *automationFlag
	srv.idle = idleTimeout()

	// Bind to the loopback interface ONLY. Never 0.0.0.0 — this service hands
	// out local file contents and must not be reachable from the network.
	// listenSingleton also enforces one instance: an older filebridge holding
	// the port is stopped and we take over.
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	ln, err := listenSingleton(addr, port)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: cannot bind %s: %v\n", addr, err)
		os.Exit(1)
	}

	idle := srv.idle
	printBanner(addr, rootReal, displayToken(token), idle, srv.automation)

	httpSrv := &http.Server{
		Handler:           srv.routes(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	// Shut down after `idle` with no browsing activity.
	go monitorIdle(httpSrv, srv, idle)

	// Shut down immediately when the extension asks (POST /shutdown).
	go func() {
		<-srv.shutdownRequested()
		fmt.Println("filebridge: shutdown requested by extension — stopping")
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = httpSrv.Shutdown(ctx)
		cancel()
	}()

	// Serve returns ErrServerClosed on a clean idle shutdown — that's success.
	if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "server stopped: %v\n", err)
		os.Exit(1)
	}
}

// idleTimeout is the configured inactivity window (env override for testing).
func idleTimeout() time.Duration {
	if v := os.Getenv("FILEBRIDGE_IDLE"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
	}
	return defaultIdleTimeout
}

// monitorIdle stops the server once no browsing request has arrived for `idle`.
func monitorIdle(httpSrv *http.Server, srv *Server, idle time.Duration) {
	interval := idle / 4
	if interval > 30*time.Second {
		interval = 30 * time.Second
	}
	if interval < 200*time.Millisecond {
		interval = 200 * time.Millisecond
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for range t.C {
		if time.Since(srv.lastActivity()) >= idle {
			fmt.Printf("filebridge: no file activity for %s — shutting down\n", idle)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = httpSrv.Shutdown(ctx)
			cancel()
			return
		}
	}
}

// generateToken returns a short, OTP-style token: 6 cryptographically-random
// decimal digits (canonical form, no separator). It is deliberately easy to
// read and type. This is safe here because the daemon is loopback-only, web
// pages can't use it (no CORS -> their preflight is refused), and wrong guesses
// are rate-limited (see failLimiter).
func generateToken() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", n.Int64()), nil
}

// displayToken renders the canonical 6-digit token as "123-456" for the banner.
func displayToken(tok string) string {
	if len(tok) == 6 {
		return tok[:3] + "-" + tok[3:]
	}
	return tok
}

func printBanner(addr, root, token string, idle time.Duration, automation bool) {
	fmt.Println("filebridge " + version + " is running")
	fmt.Println("  listening : http://" + addr + "  (loopback only)")
	fmt.Println("  root      : " + root)
	fmt.Println("  idle-stop : " + idle.String() + " with no file activity")
	if automation {
		fmt.Println("  automation: ON — page scripts may drive filebridge after unlock")
	} else {
		fmt.Println("  automation: off — typed-path picker only (--automation to enable)")
	}
	fmt.Println()
	fmt.Println("  TOKEN     : " + token)
	fmt.Println()

	if automation {
		// Printing the snippet verbatim is the point: the whole reason
		// --automation exists is to spare a caller the screenshot-and-click
		// dance, and making them reconstruct the call from prose would put half
		// of that back. unlock() both authenticates and stores the token, so
		// this is genuinely the only setup step.
		fmt.Println("Run this once per page, in the page's JS context:")
		fmt.Println()
		fmt.Println("    await window.filebridge.unlock('" + token + "')")
		fmt.Println()
		fmt.Println("then attach files with no picker, no clicks, no screenshots:")
		fmt.Println()
		fmt.Println("    await window.filebridge.attachMany([")
		fmt.Println("      ['input[type=file]', 'relative/or/absolute/path.png'],")
		fmt.Println("    ])")
		fmt.Println()
		fmt.Println("Every file read is logged below. Stop the daemon when you're done.")
	} else {
		fmt.Println("Paste the token above into the filebridge picker (opens on a file")
		fmt.Println("input, or press Ctrl/Cmd+Shift+F). It is saved in the extension.")
		fmt.Println("Every request must send it as:  Authorization: Bearer <token>")
	}
	fmt.Println()
}
