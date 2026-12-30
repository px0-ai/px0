package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	"px0/internal/render"
)

// UnderstandingLangStat summarizes file counts for one language.
type UnderstandingLangStat struct {
	Language string `json:"language"`
	Files    int    `json:"files"`
	Percent  int    `json:"percent"`
}

// UnderstandingEntrypoint highlights a key starting file for reading the codebase.
type UnderstandingEntrypoint struct {
	Path    string   `json:"path"`
	Role    string   `json:"role"`
	Symbols []string `json:"symbols,omitempty"`
}

// UnderstandingFileSummary is a compact file entry inside a module.
type UnderstandingFileSummary struct {
	Path    string   `json:"path"`
	Status  string   `json:"status,omitempty"` // git status when in changes scope
	Symbols []string `json:"symbols,omitempty"`
}

// UnderstandingModule groups related files by directory / subsystem.
type UnderstandingModule struct {
	Name        string                     `json:"name"`
	Role        string                     `json:"role"`
	FileCount   int                        `json:"fileCount"`
	PrimaryLang string                     `json:"primaryLang,omitempty"`
	Symbols     []string                   `json:"symbols,omitempty"`
	Files       []UnderstandingFileSummary `json:"files"`
	Touched     int                        `json:"touched,omitempty"`
}

// UnderstandingStep is one step in a simple guided reading path.
type UnderstandingStep struct {
	Order       int      `json:"order"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Files       []string `json:"files"`
}

// ChangedSymbol represents a function, type, class, or section added/modified/deleted in a diff.
type ChangedSymbol struct {
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Action string `json:"action"`
	Line   int    `json:"line"`
}

func pluralS(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func gitHeadSHA(root string) string {
	out, err := gitCmd(root, "rev-parse", "HEAD").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

var (
	reGoFunc      = regexp.MustCompile(`^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(`)
	reGoType      = regexp.MustCompile(`^type\s+([A-Za-z_]\w*)\s+(?:struct|interface|func|\w)`)
	reJSFunc      = regexp.MustCompile(`^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(`)
	reJSConstFn   = regexp.MustCompile(`^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>`)
	reClassDecl   = regexp.MustCompile(`^(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)`)
	rePyDef       = regexp.MustCompile(`^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(`)
	reRustFn      = regexp.MustCompile(`^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)`)
	reRustType    = regexp.MustCompile(`^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)`)
	reMdHeading   = regexp.MustCompile(`^#{1,3}\s+(.+)$`)
	reCSSRule     = regexp.MustCompile(`^([.#][A-Za-z_][\w-]*)(?:\s*[,{:\s])`)
	reHTMLSection = regexp.MustCompile(`^<(?:section|aside|header|main|nav|footer|dialog|form|div)\b[^>]*\bid="([^"]+)"`)
)

func matchSymbolLine(ext, line string) (name, kind string) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return "", ""
	}
	switch ext {
	case ".go":
		if m := reGoFunc.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1] + "()", "func"
		}
		if m := reGoType.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1], "type"
		}
	case ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx":
		if m := reJSFunc.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1] + "()", "func"
		}
		if m := reJSConstFn.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1] + "()", "func"
		}
		if m := reClassDecl.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1], "class"
		}
	case ".py":
		if m := rePyDef.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1] + "()", "func"
		}
		if m := reClassDecl.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1], "class"
		}
	case ".rs":
		if m := reRustFn.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1] + "()", "func"
		}
		if m := reRustType.FindStringSubmatch(trimmed); len(m) == 2 {
			return m[1], "type"
		}
	case ".md":
		if m := reMdHeading.FindStringSubmatch(trimmed); len(m) == 2 {
			s := m[1]
			if len(s) > 48 {
				s = s[:47] + "…"
			}
			return s, "section"
		}
	case ".css", ".scss":
		if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			if m := reCSSRule.FindStringSubmatch(trimmed); len(m) == 2 {
				return m[1], "selector"
			}
		}
	case ".html", ".htm":
		if m := reHTMLSection.FindStringSubmatch(trimmed); len(m) == 2 {
			return "#" + m[1], "section"
		}
	}
	return "", ""
}

func extractChangedSymbols(rel string, hunks []render.DiffHunk) []ChangedSymbol {
	ext := strings.ToLower(filepath.Ext(rel))
	type entry struct{ sym ChangedSymbol }
	byName := make(map[string]*entry)
	var order []string
	record := func(name, kind, action string, line int) {
		if name == "" {
			return
		}
		if existing, ok := byName[name]; ok {
			if (existing.sym.Action == "deleted" && action == "added") ||
				(existing.sym.Action == "added" && action == "deleted") {
				existing.sym.Action = "modified"
				if line > 0 {
					existing.sym.Line = line
				}
			}
			return
		}
		byName[name] = &entry{sym: ChangedSymbol{Name: name, Kind: kind, Action: action, Line: line}}
		order = append(order, name)
	}
	for _, h := range hunks {
		hunkLine := 0
		for _, r := range h.Rows {
			if hunkLine == 0 && r.NewLine > 0 {
				hunkLine = r.NewLine
			}
			if r.Type == "add" {
				if name, kind := matchSymbolLine(ext, r.Text); name != "" {
					record(name, kind, "added", r.NewLine)
				}
			} else if r.Type == "del" {
				if name, kind := matchSymbolLine(ext, r.Text); name != "" {
					ln := r.OldLine
					if hunkLine > 0 {
						ln = hunkLine
					}
					record(name, kind, "deleted", ln)
				}
			}
		}
		if ctxText := strings.TrimSpace(h.Section); ctxText != "" {
			if name, kind := matchSymbolLine(ext, ctxText); name != "" {
				record(name, kind, "modified", hunkLine)
			}
		}
	}
	out := make([]ChangedSymbol, 0, len(order))
	for _, name := range order {
		out = append(out, byName[name].sym)
		if len(out) >= 16 {
			break
		}
	}
	return out
}

// UnderstandingChange summarizes one changed file in PR / local-changes scope.
type UnderstandingChange struct {
	Path      string          `json:"path"`
	Status    string          `json:"status"`
	Additions int             `json:"additions"`
	Deletions int             `json:"deletions"`
	Summary   string          `json:"summary"`
	Symbols   []ChangedSymbol `json:"symbols,omitempty"`
}

// CodeUnderstandingResponse is returned by GET /api/understanding.
type CodeUnderstandingResponse struct {
	Scope       string                    `json:"scope"` // "codebase" | "changes"
	RepoName    string                    `json:"repoName"`
	PRMode      bool                      `json:"prMode"`
	HasChanges  bool                      `json:"hasChanges"`
	HeadSHA     string                    `json:"headSha,omitempty"`
	Summary     string                    `json:"summary"`
	TotalFiles  int                       `json:"totalFiles"`
	Languages   []UnderstandingLangStat   `json:"languages"`
	Entrypoints []UnderstandingEntrypoint `json:"entrypoints"`
	Modules     []UnderstandingModule     `json:"modules"`
	ReadingPath []UnderstandingStep       `json:"readingPath"`
	Changed     []UnderstandingChange     `json:"changed,omitempty"`
}

func langFromPath(rel string) string {
	ext := strings.ToLower(filepath.Ext(rel))
	switch ext {
	case ".go":
		return "Go"
	case ".js", ".mjs", ".cjs":
		return "JavaScript"
	case ".ts", ".tsx":
		return "TypeScript"
	case ".jsx":
		return "JSX"
	case ".py":
		return "Python"
	case ".rs":
		return "Rust"
	case ".java":
		return "Java"
	case ".rb":
		return "Ruby"
	case ".c", ".h":
		return "C"
	case ".cc", ".cpp", ".hpp":
		return "C++"
	case ".html", ".htm":
		return "HTML"
	case ".css", ".scss":
		return "CSS"
	case ".md":
		return "Markdown"
	case ".sql":
		return "SQL"
	case ".sh", ".bash", ".zsh":
		return "Shell"
	case ".json":
		return "JSON"
	case ".yaml", ".yml":
		return "YAML"
	case ".toml":
		return "TOML"
	default:
		base := strings.ToLower(filepath.Base(rel))
		if base == "dockerfile" {
			return "Docker"
		}
		if base == "makefile" {
			return "Make"
		}
		return "Other"
	}
}

func isGeneratedOrNoiseFile(rel string) bool {
	lower := strings.ToLower(rel)
	base := filepath.Base(lower)
	switch base {
	case "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "go.sum", "cargo.lock", "poetry.lock", "bun.lockb", "bun.lock":
		return true
	}
	if strings.HasSuffix(lower, ".min.js") || strings.HasSuffix(lower, ".min.css") ||
		strings.HasSuffix(lower, ".map") || strings.HasSuffix(lower, ".pb.go") ||
		strings.HasSuffix(lower, "_gen.go") || lower == "web/app.js" || lower == "web/workbench.js" {
		return true
	}
	return false
}

func isTestFile(rel string) bool {
	lower := strings.ToLower(rel)
	base := filepath.Base(lower)
	return strings.Contains(base, "_test.") || strings.Contains(base, ".test.") ||
		strings.Contains(base, ".spec.") || strings.HasPrefix(lower, "test/") ||
		strings.HasPrefix(lower, "tests/") || strings.Contains(lower, "/__tests__/")
}

func extractFileTopSymbols(root, rel string, limit int) []string {
	if limit <= 0 || isGeneratedOrNoiseFile(rel) {
		return nil
	}
	ext := strings.ToLower(filepath.Ext(rel))
	if ext == "" {
		return nil
	}
	f, err := os.Open(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		return nil
	}
	defer f.Close()

	var syms []string
	seen := make(map[string]bool)
	sc := bufio.NewScanner(f)
	linesRead := 0
	for sc.Scan() && linesRead < 400 && len(syms) < limit {
		linesRead++
		line := sc.Text()
		if name, _ := matchSymbolLine(ext, line); name != "" && !seen[name] {
			seen[name] = true
			syms = append(syms, name)
		}
	}
	return syms
}

func inferEntrypointRole(rel string) (string, int) {
	lower := strings.ToLower(rel)
	base := filepath.Base(lower)
	switch {
	case lower == "readme.md":
		return "Project overview & setup guide", 1
	case base == "main.go":
		return "Application entrypoint (Go)", 2
	case base == "server.go" || base == "app.go":
		return "HTTP server & route wiring", 3
	case lower == "web/src/main.js" || lower == "src/main.ts" || lower == "src/main.js" || lower == "src/index.ts" || lower == "src/index.js" || lower == "index.js" || lower == "index.ts":
		return "Frontend / runtime entrypoint", 4
	case lower == "web/index.html" || lower == "index.html":
		return "Primary UI shell & layout", 5
	case base == "go.mod" || base == "package.json" || base == "cargo.toml" || base == "pyproject.toml":
		return "Dependencies & project manifest", 6
	case base == "makefile" || base == "dockerfile":
		return "Build & deployment configuration", 7
	}
	return "", 0
}

func inferModuleRole(name string) string {
	lower := strings.ToLower(name)
	switch {
	case name == "(root)":
		return "Core application & top-level files"
	case lower == "web" || lower == "ui" || lower == "frontend" || lower == "client":
		return "Web UI & client-side interaction"
	case lower == "internal" || lower == "pkg" || lower == "lib" || lower == "core":
		return "Shared internal packages & libraries"
	case lower == "cmd" || lower == "cli" || lower == "bin":
		return "CLI commands & entrypoints"
	case lower == "api" || lower == "server" || lower == "backend":
		return "Backend services & API handlers"
	case lower == "docs" || lower == "doc":
		return "Documentation & guides"
	case lower == "scripts" || lower == "tools":
		return "Build, check, and automation scripts"
	case lower == "tests" || lower == "test":
		return "Automated tests & fixtures"
	case strings.HasPrefix(lower, "."):
		return "Repository & CI configuration"
	default:
		return "Application subsystem"
	}
}

func moduleKeyForPath(rel string) string {
	slash := filepath.ToSlash(rel)
	if !strings.Contains(slash, "/") {
		return "(root)"
	}
	parts := strings.Split(slash, "/")
	if parts[0] == "internal" && len(parts) >= 2 {
		return "internal/" + parts[1]
	}
	if parts[0] == "web" && len(parts) >= 2 && parts[1] == "src" {
		return "web/src"
	}
	return parts[0]
}

func (s *Server) collectReviewTargets() (targets []struct{ path, status string }, baseRef, headRef string, isPR, isUnpushed bool) {
	root := s.ix.Root()
	diffBase := s.getDiffBase()
	prHeadSHA := s.getPRHeadSHA()
	baseRef = diffBase
	headRef = "working-tree"
	isPR = s.pr != nil && prHeadSHA != ""

	if isPR {
		baseRef = diffBase
		headRef = prHeadSHA
		for path, status := range s.ix.PRFiles() {
			targets = append(targets, struct{ path, status string }{path: path, status: status})
		}
	} else {
		for path, status := range s.ix.GitStatusMap() {
			targets = append(targets, struct{ path, status string }{path: path, status: status})
		}
		if len(targets) == 0 && s.ix.BaseInfo() == nil && gitAvailable(root) {
			if upstream := gitUpstreamRef(root); upstream != "" {
				if ahead, _, hasUpstream := gitAheadBehind(root); hasUpstream && ahead > 0 {
					if cfList := gitRangeFiles(root, upstream, "HEAD"); len(cfList) > 0 {
						baseRef = upstream
						headRef = "HEAD"
						isUnpushed = true
						for _, cf := range cfList {
							targets = append(targets, struct{ path, status string }{path: cf.Path, status: cf.Status})
						}
					}
				}
			}
		}
	}

	sort.Slice(targets, func(i, j int) bool {
		return targets[i].path < targets[j].path
	})
	return targets, baseRef, headRef, isPR, isUnpushed
}

func (s *Server) handleCodeUnderstanding(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		fail(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	root := s.ix.Root()
	repoName := filepath.Base(root)
	allFiles := s.ix.Files()
	targets, baseRef, _, isPR, isUnpushed := s.collectReviewTargets()
	hasChanges := len(targets) > 0

	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if scope != "changes" && scope != "codebase" {
		if isPR {
			scope = "changes"
		} else {
			scope = "codebase"
		}
	}

	// Build map of changed files for highlighting or filtering
	changedStatus := make(map[string]string, len(targets))
	for _, t := range targets {
		changedStatus[t.path] = t.status
	}

	// Language stats across codebase (or changed files when scope=changes)
	langCounts := make(map[string]int)
	totalAnalyzed := 0
	for _, f := range allFiles {
		if isGeneratedOrNoiseFile(f.Path) {
			continue
		}
		if scope == "changes" && hasChanges {
			if _, ok := changedStatus[f.Path]; !ok {
				continue
			}
		}
		lang := langFromPath(f.Path)
		langCounts[lang]++
		totalAnalyzed++
	}
	var langs []UnderstandingLangStat
	for lang, cnt := range langCounts {
		pct := 0
		if totalAnalyzed > 0 {
			pct = (cnt * 100) / totalAnalyzed
		}
		langs = append(langs, UnderstandingLangStat{Language: lang, Files: cnt, Percent: pct})
	}
	sort.Slice(langs, func(i, j int) bool {
		if langs[i].Files != langs[j].Files {
			return langs[i].Files > langs[j].Files
		}
		return langs[i].Language < langs[j].Language
	})
	if len(langs) > 6 {
		langs = langs[:6]
	}

	// Detect entrypoints
	type epCand struct {
		ep   UnderstandingEntrypoint
		prio int
	}
	var epCands []epCand
	for _, f := range allFiles {
		if role, prio := inferEntrypointRole(f.Path); prio > 0 {
			epCands = append(epCands, epCand{
				ep: UnderstandingEntrypoint{
					Path:    f.Path,
					Role:    role,
					Symbols: extractFileTopSymbols(root, f.Path, 5),
				},
				prio: prio,
			})
		}
	}
	sort.Slice(epCands, func(i, j int) bool {
		if epCands[i].prio != epCands[j].prio {
			return epCands[i].prio < epCands[j].prio
		}
		return epCands[i].ep.Path < epCands[j].ep.Path
	})
	entrypoints := make([]UnderstandingEntrypoint, 0, min(len(epCands), 8))
	for _, c := range epCands {
		if len(entrypoints) >= 8 {
			break
		}
		entrypoints = append(entrypoints, c.ep)
	}

	// Group into modules
	type modAcc struct {
		name      string
		files     []string
		langCount map[string]int
		touched   int
	}
	modMap := make(map[string]*modAcc)
	for _, f := range allFiles {
		if isGeneratedOrNoiseFile(f.Path) {
			continue
		}
		if scope == "changes" && hasChanges {
			if _, ok := changedStatus[f.Path]; !ok {
				continue
			}
		}
		mk := moduleKeyForPath(f.Path)
		acc := modMap[mk]
		if acc == nil {
			acc = &modAcc{name: mk, langCount: make(map[string]int)}
			modMap[mk] = acc
		}
		acc.files = append(acc.files, f.Path)
		acc.langCount[langFromPath(f.Path)]++
		if _, ok := changedStatus[f.Path]; ok {
			acc.touched++
		}
	}

	var modules []UnderstandingModule
	symbolBudget := 45
	for _, acc := range modMap {
		sort.Slice(acc.files, func(i, j int) bool {
			ti, tj := isTestFile(acc.files[i]), isTestFile(acc.files[j])
			if ti != tj {
				return !ti // non-test files first
			}
			return acc.files[i] < acc.files[j]
		})
		primaryLang := ""
		bestCnt := 0
		for l, c := range acc.langCount {
			if c > bestCnt {
				bestCnt = c
				primaryLang = l
			}
		}

		var fileSummaries []UnderstandingFileSummary
		var modSymbols []string
		symSeen := make(map[string]bool)
		for _, p := range acc.files {
			if len(fileSummaries) >= 8 {
				break
			}
			var syms []string
			if symbolBudget > 0 && !isTestFile(p) {
				syms = extractFileTopSymbols(root, p, 4)
				symbolBudget--
			}
			for _, sym := range syms {
				if !symSeen[sym] && len(modSymbols) < 6 {
					symSeen[sym] = true
					modSymbols = append(modSymbols, sym)
				}
			}
			fileSummaries = append(fileSummaries, UnderstandingFileSummary{
				Path:    p,
				Status:  changedStatus[p],
				Symbols: syms,
			})
		}

		modules = append(modules, UnderstandingModule{
			Name:        acc.name,
			Role:        inferModuleRole(acc.name),
			FileCount:   len(acc.files),
			PrimaryLang: primaryLang,
			Symbols:     modSymbols,
			Files:       fileSummaries,
			Touched:     acc.touched,
		})
	}
	sort.Slice(modules, func(i, j int) bool {
		if modules[i].Name == "(root)" {
			return true
		}
		if modules[j].Name == "(root)" {
			return false
		}
		if modules[i].Touched != modules[j].Touched {
			return modules[i].Touched > modules[j].Touched
		}
		if modules[i].FileCount != modules[j].FileCount {
			return modules[i].FileCount > modules[j].FileCount
		}
		return modules[i].Name < modules[j].Name
	})

	// Changed-file details when in changes scope
	var changedDetails []UnderstandingChange
	if scope == "changes" && hasChanges {
		prHeadSHA := s.getPRHeadSHA()
		diffBase := s.getDiffBase()
		for _, t := range targets {
			if isGeneratedOrNoiseFile(t.path) {
				continue
			}
			var diffText string
			if isPR {
				diffText = gitDiffBetween(root, t.path, diffBase, prHeadSHA)
				if diffText == "" {
					diffText = gitDiffAgainst(root, t.path, diffBase)
				}
			} else if isUnpushed {
				diffText = gitDiffBetween(root, t.path, baseRef, "HEAD")
			} else {
				diffText = gitDiffAgainst(root, t.path, baseRef)
			}
			hunks := render.HighlightDiff(t.path, diffText)
			adds, dels := 0, 0
			for _, h := range hunks {
				for _, row := range h.Rows {
					if row.Type == "add" {
						adds++
					} else if row.Type == "del" {
						dels++
					}
				}
			}
			syms := extractChangedSymbols(t.path, hunks)
			sum := fmt.Sprintf("+%d / -%d lines", adds, dels)
			if len(syms) > 0 {
				names := make([]string, 0, min(len(syms), 3))
				for _, sym := range syms {
					if len(names) < 3 {
						names = append(names, sym.Name)
					}
				}
				sum = "Touches " + strings.Join(names, ", ")
			}
			changedDetails = append(changedDetails, UnderstandingChange{
				Path:      t.path,
				Status:    t.status,
				Additions: adds,
				Deletions: dels,
				Summary:   sum,
				Symbols:   syms,
			})
		}
	}

	// Build a simple 3-step reading path
	var readingPath []UnderstandingStep
	if scope == "changes" && hasChanges {
		var coreFiles, uiFiles, testFiles []string
		for _, t := range targets {
			if isGeneratedOrNoiseFile(t.path) {
				continue
			}
			if isTestFile(t.path) {
				testFiles = append(testFiles, t.path)
			} else if strings.HasPrefix(strings.ToLower(t.path), "web/") || strings.HasSuffix(strings.ToLower(t.path), ".css") || strings.HasSuffix(strings.ToLower(t.path), ".html") {
				uiFiles = append(uiFiles, t.path)
			} else {
				coreFiles = append(coreFiles, t.path)
			}
		}
		stepNum := 1
		if len(coreFiles) > 0 {
			readingPath = append(readingPath, UnderstandingStep{
				Order:       stepNum,
				Title:       "Core Logic Changes",
				Description: "Start with backend/core files to see the data model and behavior changes.",
				Files:       coreFiles[:min(len(coreFiles), 5)],
			})
			stepNum++
		}
		if len(uiFiles) > 0 {
			readingPath = append(readingPath, UnderstandingStep{
				Order:       stepNum,
				Title:       "UI & Presentation Changes",
				Description: "Follow how the changes surface in the interface and user flows.",
				Files:       uiFiles[:min(len(uiFiles), 5)],
			})
			stepNum++
		}
		if len(testFiles) > 0 {
			readingPath = append(readingPath, UnderstandingStep{
				Order:       stepNum,
				Title:       "Tests & Verification",
				Description: "Check tests to confirm expected behavior and edge-case coverage.",
				Files:       testFiles[:min(len(testFiles), 5)],
			})
		}
	} else {
		var startFiles []string
		for _, ep := range entrypoints {
			if len(startFiles) < 4 {
				startFiles = append(startFiles, ep.Path)
			}
		}
		if len(startFiles) > 0 {
			readingPath = append(readingPath, UnderstandingStep{
				Order:       1,
				Title:       "Start Here: Entrypoints & Overview",
				Description: "Begin with the project manifest and main entrypoints to see how the app boots.",
				Files:       startFiles,
			})
		}
		var coreFiles []string
		for _, m := range modules {
			if m.Name == "(root)" || strings.HasPrefix(m.Name, "internal/") || m.Name == "src" {
				for _, f := range m.Files {
					if !isTestFile(f.Path) && len(coreFiles) < 5 {
						coreFiles = append(coreFiles, f.Path)
					}
				}
			}
		}
		if len(coreFiles) > 0 {
			readingPath = append(readingPath, UnderstandingStep{
				Order:       len(readingPath) + 1,
				Title:       "Core Modules & Logic",
				Description: "Inspect the main implementation files where business logic and handlers live.",
				Files:       coreFiles,
			})
		}
		var testFiles []string
		for _, f := range allFiles {
			if isTestFile(f.Path) && len(testFiles) < 4 {
				testFiles = append(testFiles, f.Path)
			}
		}
		if len(testFiles) > 0 {
			readingPath = append(readingPath, UnderstandingStep{
				Order:       len(readingPath) + 1,
				Title:       "Tests as Executable Examples",
				Description: "Read test files to see concrete usage examples and invariants.",
				Files:       testFiles,
			})
		}
	}

	// Plain-English summary
	summary := ""
	if scope == "changes" {
		if !hasChanges {
			summary = "No local changes or active PR detected. Switch to Whole Codebase to explore the repository architecture."
		} else {
			summary = fmt.Sprintf("%d changed file%s across %d module%s.", len(targets), pluralS(len(targets)), len(modules), pluralS(len(modules)))
		}
	} else {
		topLang := ""
		if len(langs) > 0 {
			topLang = langs[0].Language
		}
		if topLang != "" {
			summary = fmt.Sprintf("%s has %d indexed files across %d modules, primarily written in %s.", repoName, totalAnalyzed, len(modules), topLang)
		} else {
			summary = fmt.Sprintf("%s has %d indexed files across %d modules.", repoName, totalAnalyzed, len(modules))
		}
	}

	writeJSON(w, CodeUnderstandingResponse{
		Scope:       scope,
		RepoName:    repoName,
		PRMode:      isPR,
		HasChanges:  hasChanges,
		HeadSHA:     gitHeadSHA(root),
		Summary:     summary,
		TotalFiles:  totalAnalyzed,
		Languages:   langs,
		Entrypoints: entrypoints,
		Modules:     modules,
		ReadingPath: readingPath,
		Changed:     changedDetails,
	})
}

// pseudocodeCache is a small bounded in-memory cache for generated pseudocode,
// keyed by (path, mode, line range, content hash) so switching tabs or
// revisiting files in Code Understanding is instant.
type pseudocodeCache struct {
	mu      sync.RWMutex
	entries map[string]string
	order   []string
	max     int
}

func newPseudocodeCache(max int) *pseudocodeCache {
	if max <= 0 {
		max = 64
	}
	return &pseudocodeCache{
		entries: make(map[string]string, max),
		max:     max,
	}
}

func (c *pseudocodeCache) Get(key string) (string, bool) {
	if c == nil || key == "" {
		return "", false
	}
	c.mu.RLock()
	v, ok := c.entries[key]
	c.mu.RUnlock()
	return v, ok
}

func (c *pseudocodeCache) Set(key, val string) {
	if c == nil || key == "" || strings.TrimSpace(val) == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[key]; !exists {
		if len(c.order) >= c.max {
			evict := c.order[0]
			c.order = c.order[1:]
			delete(c.entries, evict)
		}
		c.order = append(c.order, key)
	}
	c.entries[key] = val
}

const pseudocodeMaxLines = 600
const pseudocodeMaxBytes = 32 << 10

func numberLinesForPrompt(raw string, startLine, endLine int) (string, int, int, bool) {
	all := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	if len(all) > 0 && all[len(all)-1] == "" {
		all = all[:len(all)-1]
	}
	if len(all) == 0 {
		return "", 1, 1, false
	}
	s := startLine
	if s < 1 {
		s = 1
	}
	if s > len(all) {
		s = len(all)
	}
	e := endLine
	if e < s || e > len(all) {
		e = len(all)
	}
	var b strings.Builder
	truncated := false
	written := 0
	for ln := s; ln <= e; ln++ {
		if written >= pseudocodeMaxLines || b.Len() >= pseudocodeMaxBytes {
			truncated = true
			e = ln - 1
			break
		}
		fmt.Fprintf(&b, "%4d | %s\n", ln, all[ln-1])
		written++
	}
	return b.String(), s, e, truncated
}

func buildPseudocodePrompt(rel, mode string, startLine, endLine int, payload string, truncated bool) string {
	var b strings.Builder
	b.WriteString("Explain the code below as crisp pseudocode following these strict rules:\n\n")
	b.WriteString("STYLE RULES (ape-write-pseudocode):\n")
	b.WriteString("1. Every function or logical block has exactly three parts: signature, input/output comments, and body:\n")
	b.WriteString("   def function_name(param1, param2):  # L<start>-L<end>\n")
	b.WriteString("       # input:  <what each param represents>\n")
	b.WriteString("       # output: <what the function returns or produces>\n")
	b.WriteString("       <body>\n")
	b.WriteString("2. Each body line MUST be a pythonic, non-functional call (`object.verb(args)` or `verb(args)`) that names the operation and its operands -- NEVER English prose sentences.\n")
	b.WriteString("3. One idea per line. No type annotations, no language-specific APIs, no mutex/error-checking/logging boilerplate unless that is the core logic.\n")
	b.WriteString("4. Use `if`, `elif`, `else`, `for`, `while`, `return` sparingly with code-like conditions (e.g. `if memtable.exceeds_threshold():`).\n")
	b.WriteString("5. LINE ANCHORS: Append `# L<start>-L<end>` (or `# L<line>`) at the end of every `def` header and every body step, referencing the exact 1-based line numbers from the code below.\n")
	if mode == "diff" {
		b.WriteString("6. DIFF MODE: Focus ONLY on the functions and logic changed in this diff. Tag changed steps with:\n")
		b.WriteString("   - `# [+] L<line>` for added logic\n")
		b.WriteString("   - `# [-] L<old_line>` for removed logic\n")
		b.WriteString("   - `# [~] L<start>-L<end>` for modified logic\n")
		b.WriteString("   Use new-file line numbers for `+` / `~` / unchanged context, and old-file line numbers for `-`.\n")
	} else {
		b.WriteString("6. If the file is purely declarative (config, types, CSS, HTML), summarize its structure cleanly inside one or two `def <role>():` blocks using the same call style.\n")
	}
	b.WriteString("7. Output ONLY a single fenced ```python code block with the pseudocode. No preamble, no explanation outside the code block.\n\n")

	switch mode {
	case "diff":
		fmt.Fprintf(&b, "TARGET: Diff of `%s`\n", rel)
		if truncated {
			b.WriteString("(Diff truncated for brevity.)\n")
		}
		b.WriteString("\n```diff\n")
		b.WriteString(payload)
		if !strings.HasSuffix(payload, "\n") {
			b.WriteByte('\n')
		}
		b.WriteString("```\n")
	case "selection":
		fmt.Fprintf(&b, "TARGET: Selected lines L%d-L%d of `%s`\n\n```text\n", startLine, endLine, rel)
		b.WriteString(payload)
		b.WriteString("```\n")
	default:
		fmt.Fprintf(&b, "TARGET: File `%s` (lines L%d-L%d)\n", rel, startLine, endLine)
		if truncated {
			b.WriteString("(File truncated to first 600 lines.)\n")
		}
		b.WriteString("\n```text\n")
		b.WriteString(payload)
		b.WriteString("```\n")
	}
	return b.String()
}

func pseudocodeCacheKey(rel, mode string, startLine, endLine int, payload string) string {
	h := sha256.New()
	fmt.Fprintf(h, "v1|%s|%s|%d|%d|", rel, mode, startLine, endLine)
	h.Write([]byte(payload))
	return hex.EncodeToString(h.Sum(nil))[:24]
}

// handleUnderstandingPseudocode generates (or serves from cache) an
// ape-write-pseudocode explanation for a file, selection, or diff.
func (s *Server) handleUnderstandingPseudocode(w http.ResponseWriter, r *http.Request) {
	if !localPost(w, r) {
		return
	}
	var body struct {
		Path      string `json:"path"`
		Mode      string `json:"mode"` // "file" | "diff" | "selection"
		StartLine int    `json:"startLine"`
		EndLine   int    `json:"endLine"`
		Force     bool   `json:"force"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
		fail(w, http.StatusBadRequest, "bad request")
		return
	}
	abs, rel, ok := s.resolvePath(body.Path)
	if !ok {
		fail(w, http.StatusBadRequest, "bad path")
		return
	}

	mode := strings.ToLower(strings.TrimSpace(body.Mode))
	if mode != "diff" && mode != "selection" {
		mode = "file"
	}

	root := s.ix.Root()
	var payload string
	var truncated bool
	startLine, endLine := body.StartLine, body.EndLine

	if mode == "diff" {
		diffBase := s.getDiffBase()
		prHeadSHA := s.getPRHeadSHA()
		diff := ""
		if s.pr != nil && prHeadSHA != "" {
			diff = gitDiffBetween(root, rel, diffBase, prHeadSHA)
		}
		if diff == "" {
			diff = gitDiffAgainst(root, rel, diffBase)
		}
		if strings.TrimSpace(diff) == "" {
			// Fall back cleanly to full-file pseudocode when there is no diff.
			mode = "file"
		} else {
			if len(diff) > pseudocodeMaxBytes {
				diff = diff[:pseudocodeMaxBytes]
				truncated = true
			}
			payload = diff
			startLine, endLine = 0, 0
		}
	}

	if mode != "diff" {
		rawBytes, err := os.ReadFile(abs)
		if err != nil {
			fail(w, http.StatusNotFound, err.Error())
			return
		}
		if mode == "file" {
			startLine, endLine = 1, 0
		}
		payload, startLine, endLine, truncated = numberLinesForPrompt(string(rawBytes), startLine, endLine)
		if strings.TrimSpace(payload) == "" {
			fail(w, http.StatusBadRequest, "file is empty")
			return
		}
	}

	cacheKey := pseudocodeCacheKey(rel, mode, startLine, endLine, payload)
	if !body.Force {
		if cached, hit := s.pseudoCache.Get(cacheKey); hit {
			writeJSON(w, map[string]any{
				"cached":     true,
				"cacheKey":   cacheKey,
				"path":       rel,
				"mode":       mode,
				"startLine":  startLine,
				"endLine":    endLine,
				"pseudocode": cached,
			})
			return
		}
	}

	if !s.threadsOrFail(w) {
		return
	}

	prompt := buildPseudocodePrompt(rel, mode, startLine, endLine, payload, truncated)
	scope := ""
	if mode == "diff" && s.pr != nil {
		scope = "pr"
	}
	t, err := s.threads.Create(abs, rel, startLine, endLine, prompt, scope)
	if err != nil {
		fail(w, threadStatus(err), err.Error())
		return
	}
	writeJSON(w, map[string]any{
		"cached":    false,
		"cacheKey":  cacheKey,
		"path":      rel,
		"mode":      mode,
		"startLine": startLine,
		"endLine":   endLine,
		"thread":    t,
	})
}

// handleUnderstandingPseudocodeCache saves a completed pseudocode explanation
// into the server's in-memory cache so revisiting the file is instant.
func (s *Server) handleUnderstandingPseudocodeCache(w http.ResponseWriter, r *http.Request) {
	if !localPost(w, r) {
		return
	}
	var body struct {
		CacheKey   string `json:"cacheKey"`
		Pseudocode string `json:"pseudocode"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&body); err != nil {
		fail(w, http.StatusBadRequest, "bad request")
		return
	}
	if body.CacheKey != "" && strings.TrimSpace(body.Pseudocode) != "" {
		s.pseudoCache.Set(body.CacheKey, body.Pseudocode)
	}
	writeJSON(w, map[string]any{"ok": true})
}

const understandingFlowSchemaInstructions = `Respond with ONLY a single fenced ` + "```json" + ` block matching this exact schema (no prose outside the fence):

` + "```json" + `
{
  "title": "Short 4-8 word flow title",
  "summary": "One plain-English sentence summarizing the full end-to-end journey from entry to exit.",
  "nodes": [
    {
      "id": "unique_snake_id",
      "layer": "Subsystem / Layer name (e.g. Transport, Wire Protocol, Dispatch, BSON)",
      "title": "Clear plain-English step title (3-6 words)",
      "summary": "One crisp plain-English sentence explaining WHAT happens here and WHY it matters.",
      "input": "Short input data shape (e.g. Raw TCP bytes)",
      "output": "Short output data shape (e.g. Framed wire Message)",
      "kind": "entry | process | decision | io | state | exit",
      "file": "relative/path/from/repo/root.ext",
      "startLine": 10,
      "endLine": 42,
      "pseudocode": "def read_wire_message(socket):  # L10-L42\n    header = socket.read_exact(16)  # L18\n    validate_message_size(header.length)  # L24\n    payload = socket.read_exact(header.length - 16)  # L31\n    return WireMessage(header, payload)  # L40"
    }
  ],
  "edges": [
    {
      "from": "source_node_id",
      "to": "target_node_id",
      "label": "short data/condition label (2-4 words)",
      "kind": "normal | branch | error | async"
    }
  ]
}
` + "```" + `

CRITICAL QUALITY RULES (write for a human engineer who wants to understand the code THROUGH AND THROUGH):
1. TRACE THE TRUE END-TO-END BOUNDARY: Start at the ACTUAL entry point the user asked about (e.g. for "client request to X", start at the network/socket/HTTP/RPC ingress that receives the client request, trace through framing/decompression/admission/dispatch, and end at X). NEVER start halfway through the call stack just because you grepped a helper file first.
2. DO NOT SKIP GUARDS, RATE LIMITERS, OR SHORT-CIRCUIT BRANCHES: Read every function along the path completely — NEVER flatten a real system into a naive happy-path-only line. Explicitly include important admission control, rate limiters, auth/session checks, compression/protocol forks, size/format validations, and early-rejection/error exits as real "decision" nodes with 2+ outgoing edges (e.g. ` + "`admitted`" + ` vs ` + "`rejected (overload)`" + ` with ` + `"kind": "error"` + `, ` + "`compressed`" + ` vs ` + "`uncompressed`" + `, ` + "`valid`" + ` vs ` + "`invalid`" + `).
3. ONE COHESIVE STAGE PER BOX: Aim for 7 to 12 nodes reading LEFT-TO-RIGHT (including key decision & rejection exit nodes). Collapse thin 3-line wrapper functions that only forward arguments into their parent stage — every box must perform meaningful work, routing, or guarding.
4. REAL BRANCHING ONLY: Only use "kind": "decision" when the node actually has 2+ outgoing edges. Never create a "decision" node with only 1 outgoing edge.
5. HUMAN-READABLE PSEUDOCODE (NOT C++/Go/JS BOILERPLATE):
   - Use meaningful domain names (e.g. ` + "`wire_header`" + `, ` + "`compressed_payload`" + `, ` + "`bson_doc`" + `), NEVER cryptic parameter soup like ` + "`(vt, ptr, length, advanced, debugOffset)`" + `.
   - 4 to 7 tight lines per node: ` + "`def <clear_action>(<meaningful_inputs>):  # L<start>-L<end>`" + ` followed by concise ` + "`object.verb(args)`" + ` or ` + "`if`/`for`/`return`" + ` steps, each anchored with ` + "`# L<line>`" + ` referencing real verified line numbers in ` + "`file`" + `.
   - Escape newlines in JSON strings as \n.
6. VERIFY EVERY FILE & LINE: Investigate the real repository before answering. Every ` + "`file`" + `, ` + "`startLine`" + `, ` + "`endLine`" + `, and ` + "`# L<n>`" + ` anchor MUST exist in the repo.
7. Do NOT modify any files in the repository.`

func buildUnderstandingFlowPrompt(question, rel string, startLine, endLine int) string {
	var b strings.Builder
	b.WriteString("You are tracing a codebase to answer an engineer's question as a left-to-right flow diagram with pseudocode for each step.\n\n")
	fmt.Fprintf(&b, "QUESTION: %s\n", question)
	if rel != "" {
		if startLine > 0 && endLine >= startLine {
			fmt.Fprintf(&b, "STARTING ANCHOR: `%s` lines L%d-L%d\n", rel, startLine, endLine)
		} else {
			fmt.Fprintf(&b, "STARTING ANCHOR: `%s`\n", rel)
		}
	}
	b.WriteString("\n")
	b.WriteString(understandingFlowSchemaInstructions)
	return b.String()
}

func buildUnderstandingFollowupPrompt(message, nodeID, nodeTitle string) string {
	var b strings.Builder
	if nodeID != "" && message == "" {
		fmt.Fprintf(&b, "The user wants to trace deeper into node `%s` (%s) of the current flow.\n", nodeID, nodeTitle)
		b.WriteString("\nReturn an UPDATED complete flow JSON block that expands or replaces that node with its concrete sub-steps (keep total nodes <= 14 and preserve surrounding context).\n\n")
	} else if nodeID != "" {
		fmt.Fprintf(&b, "The user is asking a follow-up about node `%s` (%s) of the current flow:\n%s\n\n", nodeID, nodeTitle, message)
		b.WriteString("If this expands, modifies, or adds missing branches/details to the flow, return an UPDATED complete flow JSON block using the same schema. If it is purely a brief side question that does not change the flow, answer concisely in plain markdown with `file:line` links.\n\n")
	} else {
		fmt.Fprintf(&b, "FOLLOW-UP QUESTION: %s\n\n", message)
		b.WriteString("If this follow-up expands, modifies, or clarifies the flow, return an UPDATED complete flow JSON block using the same schema. If it is purely a brief side question that does not change the flow, you may answer concisely in plain markdown with `file:line` links.\n\n")
	}
	b.WriteString(understandingFlowSchemaInstructions)
	return b.String()
}

// handleUnderstandingAsk starts a new Code Understanding flow thread from a user question.
func (s *Server) handleUnderstandingAsk(w http.ResponseWriter, r *http.Request) {
	if !localPost(w, r) || !s.threadsOrFail(w) {
		return
	}
	var body struct {
		Question  string `json:"question"`
		Path      string `json:"path"`
		StartLine int    `json:"startLine"`
		EndLine   int    `json:"endLine"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&body); err != nil {
		fail(w, http.StatusBadRequest, "bad request")
		return
	}
	question := strings.TrimSpace(body.Question)
	if question == "" {
		fail(w, http.StatusBadRequest, "question is empty")
		return
	}
	var abs, rel string
	if strings.TrimSpace(body.Path) != "" {
		var ok bool
		abs, rel, ok = s.resolvePath(body.Path)
		if !ok {
			fail(w, http.StatusBadRequest, "bad path")
			return
		}
	}
	prompt := buildUnderstandingFlowPrompt(question, rel, body.StartLine, body.EndLine)
	t, err := s.threads.CreateUnderstanding(question, prompt, abs, rel, body.StartLine, body.EndLine)
	if err != nil {
		fail(w, threadStatus(err), err.Error())
		return
	}
	writeJSON(w, map[string]any{"thread": t})
}

// handleUnderstandingFollowup sends a follow-up question or node drill-down on an understanding thread.
func (s *Server) handleUnderstandingFollowup(w http.ResponseWriter, r *http.Request) {
	if !localPost(w, r) || !s.threadsOrFail(w) {
		return
	}
	var body struct {
		ID        string `json:"id"`
		Message   string `json:"message"`
		NodeID    string `json:"nodeId"`
		NodeTitle string `json:"nodeTitle"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&body); err != nil {
		fail(w, http.StatusBadRequest, "bad request")
		return
	}
	id := strings.TrimSpace(body.ID)
	msg := strings.TrimSpace(body.Message)
	nodeID := strings.TrimSpace(body.NodeID)
	if id == "" || (msg == "" && nodeID == "") {
		fail(w, http.StatusBadRequest, "id and message or nodeId are required")
		return
	}
	prompt := buildUnderstandingFollowupPrompt(msg, nodeID, strings.TrimSpace(body.NodeTitle))
	t, err := s.threads.Send(id, prompt)
	if err != nil {
		fail(w, threadStatus(err), err.Error())
		return
	}
	writeJSON(w, map[string]any{"thread": t})
}
