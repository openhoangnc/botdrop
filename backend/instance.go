package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// listenSingleton binds addr, enforcing a single running instance: if the port
// is already held by an OLDER filebridge process, that process is stopped and
// this one takes over (newest wins). If the port is held by something that is
// not filebridge, we refuse to kill it and return an error instead.
//
// The port itself is the mutual-exclusion primitive — only one process can hold
// 127.0.0.1:8765, so taking it over is exactly "run a single process".
func listenSingleton(addr string, port int) (net.Listener, error) {
	ln, err := net.Listen("tcp", addr)
	if err == nil {
		return ln, nil
	}
	if !errors.Is(err, syscall.EADDRINUSE) {
		return nil, err
	}

	// Port busy — identify the holder.
	pid := pidOnPort(port)
	if pid <= 0 {
		return nil, fmt.Errorf("port %d is in use but its owner could not be identified (is lsof available?): %w", port, err)
	}
	if pid == os.Getpid() {
		return nil, err // paranoia; shouldn't happen
	}

	self := selfName()
	name, _ := processName(pid)
	if !nameIsFilebridge(name, self) {
		return nil, fmt.Errorf("port %d is in use by pid %d (%q), which is not filebridge — refusing to kill it", port, pid, name)
	}

	fmt.Printf("filebridge: an older instance is running (pid %d); stopping it and taking over\n", pid)
	if err := killAndWait(pid, 3*time.Second); err != nil {
		return nil, fmt.Errorf("could not stop older instance (pid %d): %w", pid, err)
	}

	// Retry the bind until the kernel releases the port (up to ~3s).
	deadline := time.Now().Add(3 * time.Second)
	for {
		ln, err = net.Listen("tcp", addr)
		if err == nil {
			return ln, nil
		}
		if time.Now().After(deadline) {
			return nil, err
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// selfName is this binary's base name, used to recognize sibling instances even
// if the user built/renamed it to something other than "filebridge".
func selfName() string {
	if exe, err := os.Executable(); err == nil {
		return filepath.Base(exe)
	}
	return filepath.Base(os.Args[0])
}

func nameIsFilebridge(procName, self string) bool {
	base := filepath.Base(strings.TrimSpace(procName))
	if base == "" {
		return false
	}
	return base == self || strings.Contains(strings.ToLower(base), "filebridge")
}

// pidOnPort returns the PID listening on 127.0.0.1:port, or -1 if unknown.
func pidOnPort(port int) int {
	out, err := exec.Command("lsof", "-nP", fmt.Sprintf("-iTCP:%d", port), "-sTCP:LISTEN", "-t").Output()
	if err != nil {
		return -1
	}
	for _, f := range strings.Fields(string(out)) {
		if pid, err := strconv.Atoi(f); err == nil {
			return pid
		}
	}
	return -1
}

// processName returns the executable name (comm) for a PID.
func processName(pid int) (string, bool) {
	out, err := exec.Command("ps", "-p", strconv.Itoa(pid), "-o", "comm=").Output()
	if err != nil {
		return "", false
	}
	name := strings.TrimSpace(string(out))
	return name, name != ""
}

// killAndWait sends SIGTERM, waits up to timeout for the process to exit, then
// escalates to SIGKILL.
func killAndWait(pid int, timeout time.Duration) error {
	proc, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	_ = proc.Signal(syscall.SIGTERM)

	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !alive(pid) {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}

	_ = proc.Signal(syscall.SIGKILL)
	for i := 0; i < 40; i++ {
		if !alive(pid) {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("pid %d did not exit after SIGKILL", pid)
}

// alive reports whether a PID is still running. Signal 0 performs no delivery
// but still errors with ESRCH when the process is gone; EPERM means it exists
// but we lack permission — still alive.
func alive(pid int) bool {
	proc, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	err = proc.Signal(syscall.Signal(0))
	if err == nil {
		return true
	}
	return errors.Is(err, syscall.EPERM)
}
