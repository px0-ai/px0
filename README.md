<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://px0.ai/logo/px0-logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="https://px0.ai/logo/px0-logo-light.png">
  <img alt="px0" src="https://px0.ai/logo/px0-logo-dark.png" width="120">
</picture>

---

px0 is a code understanding and review workbench built for AI-authored software. It turns your browser into a zero-latency console where you grasp architecture, active changes, and CI health in seconds—and drop straight into verified source or diff tabs whenever you need ground truth.

As AI agents author more code from the terminal, engineering productivity is no longer constrained by how fast you type—it is constrained by how fast you can understand, verify, and ship changes. px0 replaces heavy, multi-gigabyte IDEs with a single static binary built around one unified tab bar: a pinned **workspace overview** alongside instant file, diff, walkthrough, and flow views.

- < 1 ms cold start
- ~20–30 MB server daemon RAM (~100–180 MB total with browser tab, vs. VS Code's ~1,440 MB)
- Single static Go binary with zero runtime dependencies (no Electron, no Node, no CGO)
- ~280 languages tokenized natively via Chroma

See full performance benchmarks and comparisons at [px0.ai/benchmarks](https://px0.ai/benchmarks).

## Features

- Instant workspace overview & code understanding: Land directly on a zero-latency overview showing uncommitted or PR changes with plain-English symbol summaries, key entrypoints, and core subsystems. Click any file to inspect its live diff or source in a side-by-side **Code Peek** drawer, or open full file tabs right beside the pinned `px0` tab.
- Guided Change Walkthroughs & Execution Flows: Explicitly trigger a themed **Change Walkthrough** (Change Brief, Watch-Outs & Risks, Logical Change Themes with Before/After deltas, review progress, and diff hunk peeks) or trace any end-to-end **Execution Flow** as an interactive left-to-right diagram with pseudocode and server-verified line anchors.
- Blind Commit & Push: Stage all local changes, generate an AI commit message following your configured commit instructions, commit, and push in one click (with click-to-cancel if a harness stalls).
- Pull request review & live CI checks: Review GitHub, GitLab, Gitea/Forgejo, and Bitbucket Cloud PRs (`px0 <pr-url>`) via a compact top PR strip—rendered PR description popover, live **CI Checks** popover with failure logs and 1-click **Understand** failure tracing, inline draft comments, 1-click agentic rebase, squash/merge, and branch push/pull.
- Review workbench: Run `px0` with no arguments to open a unified launchpad on a single port showing live branch & local-change status per repo, `+ Launch PR URL` child-process launching, `New tab` support, and persistent recent/pinned workspaces.
- Multi-turn agent threads: Anchor conversations to code ranges (`Alt+T`), stream live tool execution over Server-Sent Events, queue batch inline edits across files (`Alt+E`), and dispatch to Claude Code, Cursor Agent, Antigravity, OpenCode, Codex, Aider, or Goose.
- Fast code navigation & diffs: Fuzzy file search (`Cmd/Ctrl+P`), symbol outline (`Cmd/Ctrl+Shift+O`), workspace regex search (`Cmd/Ctrl+Shift+F`), split/unified diffs with single-hunk staging, and optional zero-config LSP (`F12`, `Shift+F12`, Call Trails, inline diagnostics).
- Remote-first & lightweight: Spin up on any remote server, VM, or container in `< 1 ms` (`-host 0.0.0.0`) with sandboxed traversal guards and origin verification—virtualized rendering handles 400,000-line files smoothly and frees idle memory automatically.
- Rich viewers & quick edits: 14 built-in themes, rendered Markdown with Mermaid diagrams, CSV/TSV table view, image inspector, and in-place quick edits (`Cmd/Ctrl+E`, `Cmd/Ctrl+S`).

## Installation

Quick install (macOS, Linux, BSD):

```bash
curl -fsSL https://px0.ai/install.sh | sh
```

Build from source (requires Go 1.24+ and Node.js or Bun):

```bash
git clone https://github.com/px0-ai/px0.git
cd px0
make build
install -d ~/.local/bin && install px0 ~/.local/bin/
```

To update an existing installation:

```bash
px0 --update
```

## Usage

```bash
# Open the review workbench: pick any directory or paste a PR URL
px0

# Inspect current directory
px0 .

# Inspect a specific directory or file
px0 ~/workspace/project
px0 main.go:42

# Review a pull request: GitHub, GitLab, Gitea/Forgejo/Codeberg, or Bitbucket Cloud
# (first time? see docs/features/pr-review-getting-started.md)
px0 https://github.com/owner/repo/pull/123
px0 https://gitlab.com/group/project/-/merge_requests/45
px0 https://codeberg.org/owner/repo/pulls/7
px0 https://bitbucket.org/workspace/repo/pull-requests/9

# Remote or headless server mode
px0 -host 0.0.0.0 -port 7777 ~/workspace

# Behind a reverse proxy under a subpath
px0 -base-path /rev-123/ -host 0.0.0.0 -port 7777 ~/workspace
```

When px0 binds to `0.0.0.0`, it prints a `network` URL for every unique
non-loopback IPv4 address on the machine, using the port selected by the
listener:

```text
  url:        http://0.0.0.0:7777
  network:    http://10.0.0.15:7777
  network:    http://192.168.1.42:7777
```

With no target, px0 serves the [review workbench](docs/features/workbench.md)
instead, which runs each directory or PR you open as its own px0 under
`/w/<id>/` on the same port. Its list of what you opened is saved in
`$XDG_STATE_HOME/px0/workbench.json` (or `~/.px0/workbench.json`).

Open the address that is reachable from your local machine. The list can
include LAN, VPN, and container-network addresses, depending on the remote
host's interfaces.

Access securely over Tailscale, WireGuard, reverse proxy, or Cloudflare Tunnel
with zero remote setup overhead and workspace-confined file access
(path traversal protection & DNS rebinding checks). Anyone who can reach the
address can also edit files in that workspace, so expose it only over trusted networks.
The workbench goes further: anyone who can reach it can browse and open any directory px0 can read.

## Development

```bash
git clone https://github.com/px0-ai/px0.git
cd px0

# Run tests
make test

# Live frontend development (serves web/ assets directly from disk)
go run . -dev .

# Build binary
make build
```

## Benchmarks

```bash
# Clone the benchmark corpus (~3 GB: Linux, Kubernetes, TypeScript, etc.)
./benchmark.sh --clone

# Run benchmarks across the corpus
./benchmark.sh

# Compare px0 directly against VS Code on the current workspace
./benchmark.sh --vscode .

# Profile memory lifecycle (index, search, idle memory release)
./benchmark.sh --memory bench-repos/linux
```

> **Architecture & Memory Accounting**: px0 separates the lightweight native Go daemon from the browser-rendered UI. The Go server consumes ~20–30 MB resident RAM (RSS). The active browser tab allocates ~80–150 MB for DOM nodes, V8 JS runtime, and GPU compositing. Combined, the total local memory footprint is ~100–180 MB (~85–90% lighter than Electron IDEs like VS Code at ~1,440 MB, which bundle dedicated Chromium and Node runtimes). In remote or container environments (`px0 -host 0.0.0.0`), the remote host pays strictly the ~20–30 MB server cost. See [BENCHMARKS.md](BENCHMARKS.md) for full methodology and breakdowns.

## Documentation

- [Docs](https://px0.ai/docs)
- [Benchmarks](https://px0.ai/benchmarks)
- [Blog](https://px0.ai/blog)
- [Changelog](https://px0.ai/changelog)
- [Partners](https://px0.ai/design-partners)

## License

[MIT License](LICENSE) © Arpit Bhayani
