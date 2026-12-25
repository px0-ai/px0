//go:build windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestShimTargetResolvesNpmForwarder(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe")
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	shim := filepath.Join(dir, "opencode.cmd")
	content := "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n\"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe\"   %*\r\n"
	if err := os.WriteFile(shim, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	argv := []string{shim, "run", "-m", "provider/model", "{prompt}"}
	got := directHarnessArgv(argv)
	if got[0] != target {
		t.Fatalf("argv[0] = %q, want %q", got[0], target)
	}
	if argv[0] != shim {
		t.Fatalf("input argv mutated: %q", argv[0])
	}
	if len(got) != len(argv) || got[len(got)-1] != "{prompt}" {
		t.Fatalf("args changed: %v", got)
	}
}

func TestShimTargetLeavesScriptShimsAlone(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "node.exe"), []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	shim := filepath.Join(dir, "tool.cmd")
	content := "@ECHO off\r\nSET dp0=%~dp0\r\n\"%dp0%\\node.exe\"  \"%dp0%\\cli.js\" %*\r\n"
	if err := os.WriteFile(shim, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := shimTarget(shim); got != "" {
		t.Fatalf("shimTarget = %q, want empty", got)
	}
	argv := []string{shim, "run"}
	if got := directHarnessArgv(argv); got[0] != shim {
		t.Fatalf("argv[0] = %q, want unchanged", got[0])
	}
}

func TestShimTargetIgnoresNonShimAndMissingTarget(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "tool.exe")
	if err := os.WriteFile(exe, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := shimTarget(exe); got != "" {
		t.Fatalf("shimTarget(exe) = %q, want empty", got)
	}

	shim := filepath.Join(dir, "missing.cmd")
	content := "@ECHO off\r\n\"%dp0%\\gone.exe\" %*\r\n"
	if err := os.WriteFile(shim, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := shimTarget(shim); got != "" {
		t.Fatalf("shimTarget(missing target) = %q, want empty", got)
	}
}
