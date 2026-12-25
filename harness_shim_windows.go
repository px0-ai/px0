//go:build windows

package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// npm installs global CLIs on Windows as a pair: the real executable under
// node_modules and a .cmd shim on PATH. exec.LookPath finds the .cmd, and Go
// runs .cmd files through cmd.exe, which ends an argument at its first
// newline. A multi-line prompt (every thread prompt starts with ground rules
// followed by the user's message) would reach the CLI cut down to its first
// line. Resolve the shim to the executable it forwards to and run that
// directly instead.
var shimDirVar = regexp.MustCompile(`(?i)%~dp0|%dp0%`)

// directHarnessArgv rewrites argv[0] from a Windows command-script shim to
// the real executable the shim runs. Anything else is returned unchanged.
func directHarnessArgv(argv []string) []string {
	if len(argv) == 0 {
		return argv
	}
	target := shimTarget(argv[0])
	if target == "" {
		return argv
	}
	out := append([]string(nil), argv...)
	out[0] = target
	return out
}

// shimTarget returns the executable a simple forwarding .cmd/.bat shim runs,
// or "" when the file is not such a shim or its target cannot be found.
func shimTarget(shim string) string {
	ext := strings.ToLower(filepath.Ext(shim))
	if ext != ".cmd" && ext != ".bat" {
		return ""
	}
	info, err := os.Stat(shim)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return ""
	}
	data, err := os.ReadFile(shim)
	if err != nil {
		return ""
	}
	dir := filepath.Dir(shim) + `\`
	for _, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		// Only a line that forwards the caller's arguments is the command.
		// npm's shim ends with %*; tolerate %1 for hand-written shims.
		cut := -1
		for _, marker := range []string{"%*", "%1"} {
			if i := strings.Index(line, marker); i >= 0 && (cut < 0 || i < cut) {
				cut = i
			}
		}
		if cut < 0 {
			continue
		}
		line = strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(line[:cut]), "@"))
		var word string
		if strings.HasPrefix(line, `"`) {
			end := strings.Index(line[1:], `"`)
			if end < 0 {
				continue
			}
			word = line[1 : 1+end]
			if rest := strings.TrimSpace(line[2+end:]); rest != "" {
				continue // runs a script or passes extra arguments, not a bare executable
			}
		} else {
			fields := strings.Fields(line)
			if len(fields) != 1 {
				continue
			}
			word = fields[0]
		}
		word = shimDirVar.ReplaceAllString(word, dir)
		if !filepath.IsAbs(word) {
			continue
		}
		switch strings.ToLower(filepath.Ext(word)) {
		case ".exe", ".com":
		default:
			continue
		}
		clean := filepath.Clean(word)
		if st, err := os.Stat(clean); err == nil && st.Mode().IsRegular() {
			return clean
		}
	}
	return ""
}
