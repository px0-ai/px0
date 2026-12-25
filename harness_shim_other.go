//go:build !windows

package main

// directHarnessArgv is a no-op outside Windows, where .cmd/.bat shims do not
// exist and harness binaries are executed directly.
func directHarnessArgv(argv []string) []string { return argv }
