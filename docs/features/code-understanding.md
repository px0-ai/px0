# Code Understanding, Change Walkthroughs & Execution Flows

px0 lands directly on a unified workspace tab (pinned at the left of the top tab bar with the `px0` logo) designed for **human comprehension first**, with instant drill-down into real diffs and source code whenever you need ground truth.

---

## 1. Instant Workspace Overview (0 ms, Zero Tokens)

Opening any repository (`px0 .`) or pull request (`px0 <pr-url>`) immediately computes a static structural view on the server (`GET /api/understanding`):

* **Repository Summary & Language Mix:** File count, primary languages, and live git status (`working tree clean`, `N files modified`, `unpushed commits`, or `pull request`).
* **Active Changes Table** *(shown only when uncommitted, unpushed, or PR changes exist):* Lists each modified file with a plain-English summary of touched functions/types and `+add / -del` counts. Updates live via `git:status` SSE events and disappears automatically once the working tree is clean.
* **Start Reading & Architecture:** A 2-column map of real code entrypoints and core subsystems (automatically filtering out non-code noise such as dotfiles, lockfiles, and build scripts), each with a 1-click **Trace** button.
* **Trace Bar:** Type any execution path (e.g., *"how a PR review submits to GitHub"*) and press `Enter` to trace it end-to-end. Clicking **Trace** with an empty input highlights the bar and suggests 3 clickable repo-specific examples.

---

## 2. Guided Change Walkthroughs (Explicit Trigger)

For long pull requests or large local diffs, a single flowchart hides too much. Click **Build walkthrough** on the Active Changes card (`POST /api/understanding/walkthrough`) to generate a structured review walkthrough using your configured coding harness:

* **Change Brief:** A 2–3 sentence plain-English summary of intent and caller/user impact, paired with a live `X / N reviewed` progress bar.
* **Watch-Outs & Risks:** High-signal risk callouts (API/schema changes, polling/rate-limit impacts, concurrency, missing tests) with clickable `file:line` diff peeks.
* **Logical Change Themes:** Groups the entire diff into 2–6 cohesive chapters ordered for understanding (not alphabetically by file). Each theme includes:
  * A review checkbox (`✓`)
  * `Before` → `After` behavioral deltas
  * Clickable key hunks (`file:start-end`, symbol name, 1-line explanation)
  * A per-theme **Trace flow →** button to generate a focused execution diagram for just that subsystem

Walkthroughs are never auto-triggered on startup—they run only when you click **Build walkthrough**.

---

## 3. Interactive Execution Flows & Grounded Verification

Tracing any question, entrypoint, subsystem, or theme (`POST /api/understanding/ask`) renders an interactive left-to-right DAG flow diagram:

* **Rich Flow Cards:** Each stage displays its subsystem layer, plain-English summary, input → output shape, optional `Added` / `Modified` / `Removed` change badge + `Before`/`After` delta, and syntax-highlighted pseudocode with `# L<n>` anchors.
* **Deterministic Line Verification (`POST /api/understanding/verify`):** After a flow renders, px0 verifies every node's file path and line range on disk and attaches a `✓ Verified` (or `⚠ Unverified`) badge.
* **Keyboard Navigation & Controls:** Step through connected nodes with `←`, `→`, `↑`, `↓`, press `P` (or click **Hide pseudocode**) to collapse/expand all pseudocode in place without changing zoom, and click **Fit to screen** to frame the entire flow.
* **Multi-Turn Inline Follow-Ups:** Ask a follow-up directly on any card; answers stack cleanly above that card's input box (with clickable `file:line` links) so you can ask follow-ups on follow-ups without leaving the workflow.

---

## 4. Side-by-Side Diff & Code Peek Drawer

Clicking any changed file, walkthrough hunk, watch-out, entrypoint, or flow node opens a collapsible right-hand **Code Peek** drawer without losing your place:

* **Diff | Source Toggle:** Shows live syntax-highlighted diff hunks from `/api/diff` for changed files, or full Chroma-highlighted source lines from `/api/file`.
* **Anchored Highlighting:** Highlights the exact `startLine..endLine` range when inspecting a hunk or flow node, and displays clean unhighlighted source when browsing a whole file.
* **Open in Read ↗:** Opens the file as a full tab right beside the pinned `px0` tab in the unified top bar for deep LSP navigation (`F12`, `Shift+F12`, search, inline comments).

---

## 5. Blind Commit & Push

When uncommitted local changes exist, the Active Changes card offers **Blind Commit & Push** next to **Build walkthrough**:

1. Stages all uncommitted changes (`POST /api/git/stage`).
2. Generates a commit message via your selected coding harness (`POST /api/git/commit-message`), respecting your **commit instructions** setting (`Settings → Git & Diff → git.commitMessageInstruction`, linked right below the button).
3. Commits (`POST /api/git/commit`) and pushes (`POST /api/git/push`) automatically.
4. Click the button again while running (`Writing (Ns) · Cancel`) to cancel an in-flight job immediately.
