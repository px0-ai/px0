package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"px0/internal/render"
)

// ReviewWorkflowDef defines a customizable multi-stage review pipeline.
type ReviewWorkflowDef struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	Description string           `json:"description,omitempty"`
	Stages      []ReviewStageDef `json:"stages"`
}

// ReviewStageDef represents a single review stage / question in the pipeline.
type ReviewStageDef struct {
	ID                  string `json:"id"`
	Title               string `json:"title"`
	Question            string `json:"question"`
	Prompt              string `json:"prompt"`
	PassPreviousContext bool   `json:"passPreviousContext"`
	Harness             string `json:"harness,omitempty"`
	Model               string `json:"model,omitempty"`
}

// ReviewStageState tracks the live execution of a single stage.
type ReviewStageState struct {
	Def      ReviewStageDef `json:"def"`
	ThreadID string         `json:"threadId,omitempty"`
	Status   string         `json:"status"` // "pending", "running", "completed", "failed", "stopped"
	Error    string         `json:"error,omitempty"`
	Started  int64          `json:"started,omitempty"`
	Finished int64          `json:"finished,omitempty"`
}

// ReviewFinding is a structured, actionable finding anchored to a file and line.
type ReviewFinding struct {
	ID           string `json:"id"`
	StageID      string `json:"stageId"`
	StageTitle   string `json:"stageTitle"`
	Severity     string `json:"severity"` // "blocker" | "warning" | "question" | "nit"
	Path         string `json:"path"`
	Line         int    `json:"line"`
	Title        string `json:"title"`
	Body         string `json:"body"`
	SuggestedFix string `json:"suggestedFix,omitempty"`
	Dismissed    bool   `json:"dismissed,omitempty"`
}

// ReviewWorkflowRun represents an active or past execution of a workflow.
type ReviewWorkflowRun struct {
	ID          string              `json:"id"`
	WorkflowID  string              `json:"workflowId"`
	Status      string              `json:"status"` // "idle", "running", "completed", "stopped", "failed"
	ActiveStage int                 `json:"activeStage"`
	Stages      []*ReviewStageState `json:"stages"`
	Findings    []ReviewFinding     `json:"findings,omitempty"`
	Created     int64               `json:"created"`
	Updated     int64               `json:"updated"`
	HeadSHA     string              `json:"headSha,omitempty"`
	DiffBase    string              `json:"diffBase,omitempty"`
	CurrentHead string              `json:"currentHead,omitempty"`
	Stale       bool                `json:"stale,omitempty"`
	StaleReason string              `json:"staleReason,omitempty"`
}

// ReviewWorkflowConfig holds the review workflow stages and metadata.
type ReviewWorkflowConfig struct {
	Name      string              `json:"name"`
	Stages    []ReviewStageDef    `json:"stages"`
	Workflows []ReviewWorkflowDef `json:"workflows,omitempty"`
	ActiveID  string              `json:"activeId,omitempty"`
}

// defaultWorkflows returns the single default review workflow.
func defaultWorkflows() []ReviewWorkflowDef {
	return []ReviewWorkflowDef{
		{
			ID:          "standard",
			Name:        "PR Review Workflow",
			Description: "Sequential review workflow answering key PR questions: intent, performance, quality, and testing.",
			Stages: []ReviewStageDef{
				{
					ID:                  "summary",
					Title:               "What this PR does",
					Question:            "What does this PR do and what problem does it solve?",
					Prompt:              "Analyze this pull request's diff and description. Provide a concise explanation of what this PR accomplishes, what problem it solves, and list the key components and files changed. Cite file paths and line ranges where relevant.",
					PassPreviousContext: false,
				},
				{
					ID:                  "performance",
					Title:               "Performance Impact",
					Question:            "Are there any performance bottlenecks, lock contentions, or leaks?",
					Prompt:              "Review the changes for performance implications: computational complexity, memory allocations, potential blocking I/O operations, database/network bottlenecks, or mutex/lock contention. Identify any hotspots with exact file:line references.",
					PassPreviousContext: true,
				},
				{
					ID:                  "architecture",
					Title:               "Architecture & Quality",
					Question:            "How does this impact design modularity, edge cases, and maintainability?",
					Prompt:              "Evaluate the software architecture, design modularity, readability, maintainability, and error handling. Note any anti-patterns, edge cases that might fail silently, or breaking API changes.",
					PassPreviousContext: true,
				},
				{
					ID:                  "testing",
					Title:               "Testing & Edge Cases",
					Question:            "Are there missing tests or verification steps?",
					Prompt:              "Check test coverage for the changes. Are new code paths, error states, and edge conditions tested? Suggest specific tests or verification checks if coverage is incomplete.",
					PassPreviousContext: true,
				},
			},
		},
	}
}

// ReviewWorkflowManager coordinates workflow definitions and sequential multi-stage execution.
type ReviewWorkflowManager struct {
	server    *Server
	mu        sync.Mutex
	config    ReviewWorkflowConfig
	run       *ReviewWorkflowRun
	cancelFn  context.CancelFunc
	subs      map[chan reviewWorkflowEvent]struct{}
}

type reviewWorkflowEvent struct {
	Name string `json:"event"`
	Data string `json:"data"`
}

func newReviewWorkflowManager(s *Server) *ReviewWorkflowManager {
	mgr := &ReviewWorkflowManager{
		server: s,
		subs:   make(map[chan reviewWorkflowEvent]struct{}),
	}
	mgr.loadConfig()
	return mgr
}

func (m *ReviewWorkflowManager) configFilePath() string {
	if m.server == nil || m.server.ix == nil {
		return ""
	}
	return filepath.Join(m.server.ix.Root(), ".px0", "workflows.json")
}

func (m *ReviewWorkflowManager) loadConfig() ReviewWorkflowConfig {
	m.mu.Lock()
	defer m.mu.Unlock()

	defaults := defaultWorkflows()
	cfg := ReviewWorkflowConfig{
		Name:      defaults[0].Name,
		Stages:    defaults[0].Stages,
		Workflows: defaults,
		ActiveID:  defaults[0].ID,
	}

	p := m.configFilePath()
	if p != "" {
		if data, err := os.ReadFile(p); err == nil {
			var loaded ReviewWorkflowConfig
			if err := json.Unmarshal(data, &loaded); err == nil {
				if len(loaded.Stages) > 0 {
					cfg.Stages = loaded.Stages
					if loaded.Name != "" {
						cfg.Name = loaded.Name
					}
					cfg.Workflows = []ReviewWorkflowDef{{ID: "standard", Name: cfg.Name, Stages: cfg.Stages}}
					cfg.ActiveID = "standard"
				} else if len(loaded.Workflows) > 0 {
					cfg.Workflows = loaded.Workflows
					cfg.Name = loaded.Workflows[0].Name
					cfg.Stages = loaded.Workflows[0].Stages
					cfg.ActiveID = loaded.Workflows[0].ID
				}
			}
		}
	}
	m.config = cfg
	return cfg
}

func (m *ReviewWorkflowManager) saveConfig(cfg ReviewWorkflowConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if len(cfg.Stages) > 0 {
		if cfg.Name == "" {
			cfg.Name = "PR Review Workflow"
		}
		cfg.Workflows = []ReviewWorkflowDef{
			{
				ID:     "standard",
				Name:   cfg.Name,
				Stages: cfg.Stages,
			},
		}
		cfg.ActiveID = "standard"
	} else if len(cfg.Workflows) > 0 {
		cfg.Name = cfg.Workflows[0].Name
		cfg.Stages = cfg.Workflows[0].Stages
		cfg.ActiveID = cfg.Workflows[0].ID
	} else {
		return errors.New("at least one stage is required in the review workflow")
	}
	m.config = cfg

	// Sync active run's stage definitions if a run exists
	if m.run != nil {
		activeStages := cfg.Stages
		newStages := make([]*ReviewStageState, len(activeStages))
		for i, st := range activeStages {
			var matched *ReviewStageState
			for _, existing := range m.run.Stages {
				if existing.Def.ID == st.ID {
					existing.Def = st
					matched = existing
					break
				}
			}
			if matched != nil {
				newStages[i] = matched
			} else {
				newStages[i] = &ReviewStageState{
					Def:    st,
					Status: "pending",
				}
			}
		}
		m.run.Stages = newStages
		if m.run.ActiveStage >= len(newStages) {
			if len(newStages) > 0 {
				m.run.ActiveStage = len(newStages) - 1
			} else {
				m.run.ActiveStage = 0
			}
		}
		m.broadcastLocked("run_started", m.run)
	}

	p := m.configFilePath()
	if p == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, data, 0644)
}

func (m *ReviewWorkflowManager) getConfig() ReviewWorkflowConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.config
}

func copyRun(run *ReviewWorkflowRun) *ReviewWorkflowRun {
	if run == nil {
		return nil
	}
	c := *run
	c.Stages = make([]*ReviewStageState, len(run.Stages))
	for i, st := range run.Stages {
		stCopy := *st
		c.Stages[i] = &stCopy
	}
	if len(run.Findings) > 0 {
		c.Findings = make([]ReviewFinding, len(run.Findings))
		copy(c.Findings, run.Findings)
	}
	return &c
}

func gitHeadSHA(root string) string {
	if root == "" || !gitAvailable(root) {
		return ""
	}
	out, err := gitCmd(root, "rev-parse", "HEAD").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func shortCommitSHA(sha string) string {
	sha = strings.TrimSpace(sha)
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}

func (m *ReviewWorkflowManager) currentCommitState() (headSHA, diffBase string) {
	if m.server == nil {
		return "", ""
	}
	if m.server.ix != nil {
		headSHA = gitHeadSHA(m.server.ix.Root())
	}
	if headSHA == "" {
		headSHA = m.server.getPRHeadSHA()
	}
	diffBase = m.server.getDiffBase()
	return headSHA, diffBase
}

func applyStaleness(c *ReviewWorkflowRun, curHead, curBase string) {
	if c == nil {
		return
	}
	c.CurrentHead = curHead
	c.Stale = false
	c.StaleReason = ""
	if c.HeadSHA != "" && curHead != "" && c.HeadSHA != curHead {
		c.Stale = true
		c.StaleReason = fmt.Sprintf("Commit changed (%s → %s) since this analysis ran.", shortCommitSHA(c.HeadSHA), shortCommitSHA(curHead))
		return
	}
	if c.DiffBase != "" && curBase != "" && c.DiffBase != curBase {
		c.Stale = true
		c.StaleReason = "Base branch or diff range changed since this analysis ran."
	}
}

func (m *ReviewWorkflowManager) getRun() *ReviewWorkflowRun {
	curHead, curBase := m.currentCommitState()
	m.mu.Lock()
	defer m.mu.Unlock()
	c := copyRun(m.run)
	applyStaleness(c, curHead, curBase)
	return c
}

func (m *ReviewWorkflowManager) broadcastLocked(name string, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		return
	}
	ev := reviewWorkflowEvent{Name: name, Data: string(data)}
	for ch := range m.subs {
		select {
		case ch <- ev:
		default:
		}
	}
}

// Run starts executing the chosen workflow sequentially stage by stage.
func (m *ReviewWorkflowManager) Run(workflowID string, startStageIndex int) (*ReviewWorkflowRun, error) {
	headSHA, diffBase := m.currentCommitState()
	m.mu.Lock()

	// Find the workflow definition
	var targetDef *ReviewWorkflowDef
	if len(m.config.Stages) > 0 {
		targetDef = &ReviewWorkflowDef{
			ID:     "standard",
			Name:   m.config.Name,
			Stages: m.config.Stages,
		}
	} else if len(m.config.Workflows) > 0 {
		targetDef = &m.config.Workflows[0]
	} else {
		m.mu.Unlock()
		return nil, errors.New("no stages defined in review workflow")
	}

	// Cancel previous run if still active
	if m.cancelFn != nil {
		m.cancelFn()
		m.cancelFn = nil
	}

	if startStageIndex < 0 || startStageIndex >= len(targetDef.Stages) {
		startStageIndex = 0
	}

	stages := make([]*ReviewStageState, len(targetDef.Stages))
	for i, st := range targetDef.Stages {
		status := "pending"
		var prevThreadID string
		// Preserve previous stages if resuming from a mid-point
		if m.run != nil && m.run.WorkflowID == targetDef.ID && i < len(m.run.Stages) {
			if i < startStageIndex {
				status = m.run.Stages[i].Status
				prevThreadID = m.run.Stages[i].ThreadID
			}
		}
		stages[i] = &ReviewStageState{
			Def:      st,
			Status:   status,
			ThreadID: prevThreadID,
		}
	}

	// Preserve findings from earlier stages when resuming from a mid-point
	var preservedFindings []ReviewFinding
	if m.run != nil && m.run.WorkflowID == targetDef.ID && startStageIndex > 0 {
		keepStageIDs := make(map[string]bool)
		for i := 0; i < startStageIndex && i < len(stages); i++ {
			keepStageIDs[stages[i].Def.ID] = true
		}
		for _, f := range m.run.Findings {
			if keepStageIDs[f.StageID] {
				preservedFindings = append(preservedFindings, f)
			}
		}
	}

	run := &ReviewWorkflowRun{
		ID:          fmt.Sprintf("wf-%d", time.Now().UnixMilli()),
		WorkflowID:  targetDef.ID,
		Status:      "running",
		ActiveStage: startStageIndex,
		Stages:      stages,
		Findings:    preservedFindings,
		Created:     time.Now().UnixMilli(),
		Updated:     time.Now().UnixMilli(),
		HeadSHA:     headSHA,
		DiffBase:    diffBase,
		CurrentHead: headSHA,
	}
	m.run = run

	ctx, cancel := context.WithCancel(context.Background())
	m.cancelFn = cancel

	m.broadcastLocked("run_started", run)
	m.mu.Unlock()

	go m.orchestrate(ctx, run, startStageIndex)

	return m.getRun(), nil
}

// Stop cancels the running stage and pauses the workflow.
func (m *ReviewWorkflowManager) Stop() (*ReviewWorkflowRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.run == nil || m.run.Status != "running" {
		return copyRun(m.run), nil
	}

	if m.cancelFn != nil {
		m.cancelFn()
		m.cancelFn = nil
	}

	m.run.Status = "stopped"
	m.run.Updated = time.Now().UnixMilli()
	if m.run.ActiveStage >= 0 && m.run.ActiveStage < len(m.run.Stages) {
		curr := m.run.Stages[m.run.ActiveStage]
		if curr.Status == "running" {
			curr.Status = "stopped"
			curr.Finished = time.Now().UnixMilli()
			if curr.ThreadID != "" && m.server != nil && m.server.threads != nil {
				m.server.threads.Cancel(curr.ThreadID)
			}
		}
	}
	m.broadcastLocked("run_stopped", m.run)
	return copyRun(m.run), nil
}

func (m *ReviewWorkflowManager) orchestrate(ctx context.Context, run *ReviewWorkflowRun, startIdx int) {
	defer func() {
		m.mu.Lock()
		if m.run != nil && m.run.ID == run.ID && m.run.Status == "running" {
			m.run.Status = "completed"
			m.run.Updated = time.Now().UnixMilli()
			m.broadcastLocked("run_completed", m.run)
		}
		m.mu.Unlock()
	}()

	for idx := startIdx; ; idx++ {
		select {
		case <-ctx.Done():
			return
		default:
		}

		m.mu.Lock()
		if idx >= len(run.Stages) {
			m.mu.Unlock()
			break
		}
		stage := run.Stages[idx]
		stageDef := stage.Def
		var prevThreadID, prevTitle string
		if stageDef.PassPreviousContext && idx > 0 && idx-1 < len(run.Stages) {
			prevStage := run.Stages[idx-1]
			prevThreadID = prevStage.ThreadID
			prevTitle = prevStage.Def.Title
		}
		run.ActiveStage = idx
		stage.Status = "running"
		stage.Started = time.Now().UnixMilli()
		run.Updated = stage.Started
		m.broadcastLocked("stage_started", map[string]any{
			"runId":      run.ID,
			"stageIndex": idx,
			"stage":      stage,
		})
		m.mu.Unlock()

		// Build prompt with context if requested
		fullPrompt := stageDef.Prompt
		if stageDef.PassPreviousContext && prevThreadID != "" && m.server != nil && m.server.threads != nil {
			if prevT := m.server.threads.Get(prevThreadID); prevT != nil && len(prevT.Turns) > 0 {
				prevReply := strings.TrimSpace(prevT.Turns[len(prevT.Turns)-1].Reply)
				if len(prevReply) > 1800 {
					prevReply = prevReply[:1800] + "..."
				}
				if prevReply != "" {
					fullPrompt = fmt.Sprintf("Context from previous review stage (%s):\n\"\"\"\n%s\n\"\"\"\n\nReview Question for this stage:\n%s\n\nInstructions:\n%s",
						prevTitle, prevReply, stageDef.Question, stageDef.Prompt)
				}
			}
		}
		fullPrompt += structuredFindingsPromptSuffix

		// Determine scope: if PR review session, scope is "pr", else ""
		scope := ""
		if m.server != nil && m.server.pr != nil {
			scope = "pr"
		}

		if m.server == nil || m.server.threads == nil {
			m.mu.Lock()
			stage.Status = "failed"
			stage.Error = "AI thread system not available"
			stage.Finished = time.Now().UnixMilli()
			run.Status = "failed"
			run.Updated = stage.Finished
			m.broadcastLocked("stage_failed", map[string]any{
				"runId":      run.ID,
				"stageIndex": idx,
				"stage":      stage,
			})
			m.mu.Unlock()
			return
		}

		// Create thread and trigger turn execution
		t, err := m.server.threads.Create("", "", 0, 0, fullPrompt, scope)
		if err != nil {
			m.mu.Lock()
			stage.Status = "failed"
			stage.Error = err.Error()
			stage.Finished = time.Now().UnixMilli()
			run.Status = "failed"
			run.Updated = stage.Finished
			m.broadcastLocked("stage_failed", map[string]any{
				"runId":      run.ID,
				"stageIndex": idx,
				"stage":      stage,
			})
			m.mu.Unlock()
			return
		}

		m.mu.Lock()
		stage.ThreadID = t.ID
		m.broadcastLocked("stage_updated", map[string]any{
			"runId":      run.ID,
			"stageIndex": idx,
			"stage":      stage,
		})
		m.mu.Unlock()

		// Wait for thread turn to complete
		err = m.waitForThreadTurn(ctx, t.ID)
		if err != nil {
			m.mu.Lock()
			stage.Finished = time.Now().UnixMilli()
			if errors.Is(err, context.Canceled) {
				stage.Status = "stopped"
				if run.Status == "running" {
					run.Status = "stopped"
					run.Updated = stage.Finished
				}
				m.broadcastLocked("stage_updated", map[string]any{
					"runId":      run.ID,
					"stageIndex": idx,
					"stage":      stage,
				})
			} else {
				stage.Status = "failed"
				stage.Error = err.Error()
				run.Status = "failed"
				run.Updated = stage.Finished
				m.broadcastLocked("stage_failed", map[string]any{
					"runId":      run.ID,
					"stageIndex": idx,
					"stage":      stage,
				})
			}
			m.mu.Unlock()
			return
		}

		// Extract structured findings from this stage's final reply
		var stageFindings []ReviewFinding
		if m.server != nil && m.server.threads != nil {
			if doneT := m.server.threads.Get(t.ID); doneT != nil && len(doneT.Turns) > 0 {
				reply := doneT.Turns[len(doneT.Turns)-1].Reply
				stageFindings = extractFindingsFromReply(stageDef.ID, stageDef.Title, reply)
			}
		}

		m.mu.Lock()
		stage.Status = "completed"
		stage.Finished = time.Now().UnixMilli()
		run.Updated = stage.Finished
		if len(stageFindings) > 0 {
			run.Findings = mergeStageFindings(run.Findings, stageDef.ID, stageFindings)
		}
		m.broadcastLocked("stage_completed", map[string]any{
			"runId":      run.ID,
			"stageIndex": idx,
			"stage":      stage,
			"findings":   run.Findings,
		})
		m.mu.Unlock()

		// Brief pause between stages
		select {
		case <-ctx.Done():
			return
		case <-time.After(300 * time.Millisecond):
		}
	}
}

func (m *ReviewWorkflowManager) waitForThreadTurn(ctx context.Context, threadID string) error {
	ch, initial, unsub, ok := m.server.threads.subscribe(threadID)
	if !ok {
		return errors.New("failed to subscribe to thread")
	}
	defer unsub()

	// Check initial state
	if initial.name == "thread" {
		var t thread
		if err := json.Unmarshal(initial.data, &t); err == nil {
			if !t.running() {
				if len(t.Turns) > 0 {
					lastTurn := t.Turns[len(t.Turns)-1]
					if lastTurn.Error != "" {
						return errors.New(lastTurn.Error)
					}
				}
				return nil
			}
		}
	}

	for {
		select {
		case <-ctx.Done():
			m.server.threads.Cancel(threadID)
			return context.Canceled
		case ev, open := <-ch:
			if !open {
				return errors.New("thread event feed closed prematurely")
			}
			if ev.name == "thread" {
				var t thread
				if err := json.Unmarshal(ev.data, &t); err == nil {
					if !t.running() {
						if len(t.Turns) > 0 {
							lastTurn := t.Turns[len(t.Turns)-1]
							if lastTurn.Error != "" {
								return errors.New(lastTurn.Error)
							}
						}
						return nil
					}
				}
			}
		}
	}
}

func (m *ReviewWorkflowManager) subscribe() (chan reviewWorkflowEvent, func()) {
	m.mu.Lock()
	defer m.mu.Unlock()

	ch := make(chan reviewWorkflowEvent, 64)
	m.subs[ch] = struct{}{}
	unsub := func() {
		m.mu.Lock()
		delete(m.subs, ch)
		close(ch)
		m.mu.Unlock()
	}
	return ch, unsub
}

// ---------------------------------------------------------------- HTTP Handlers

func (s *Server) handleReviewWorkflowConfig(w http.ResponseWriter, r *http.Request) {
	if s.reviewFlow == nil {
		fail(w, http.StatusServiceUnavailable, "review workflow unavailable")
		return
	}
	if r.Method == http.MethodGet {
		writeJSON(w, s.reviewFlow.getConfig())
		return
	}
	if r.Method == http.MethodPost {
		if !localPost(w, r) {
			return
		}
		var cfg ReviewWorkflowConfig
		if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
			fail(w, http.StatusBadRequest, "invalid json: "+err.Error())
			return
		}
		if err := s.reviewFlow.saveConfig(cfg); err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, map[string]any{"ok": true, "config": s.reviewFlow.getConfig()})
		return
	}
	fail(w, http.StatusMethodNotAllowed, "method not allowed")
}

func (s *Server) handleReviewWorkflowRun(w http.ResponseWriter, r *http.Request) {
	if !localPost(w, r) {
		return
	}
	if s.reviewFlow == nil {
		fail(w, http.StatusServiceUnavailable, "review workflow not available")
		return
	}
	var body struct {
		WorkflowID string `json:"workflowId"`
		StageIndex int    `json:"stageIndex"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	run, err := s.reviewFlow.Run(body.WorkflowID, body.StageIndex)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true, "run": run})
}

func (s *Server) handleReviewWorkflowStop(w http.ResponseWriter, r *http.Request) {
	if !localPost(w, r) {
		return
	}
	if s.reviewFlow == nil {
		fail(w, http.StatusServiceUnavailable, "review workflow not available")
		return
	}
	run, err := s.reviewFlow.Stop()
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true, "run": run})
}

func (m *ReviewWorkflowManager) SetFindingDismissed(id string, dismissed bool) (*ReviewWorkflowRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.run == nil {
		return nil, errors.New("no active review run")
	}
	found := false
	for i := range m.run.Findings {
		if m.run.Findings[i].ID == id {
			m.run.Findings[i].Dismissed = dismissed
			found = true
			break
		}
	}
	if !found {
		return nil, errors.New("finding not found")
	}
	m.run.Updated = time.Now().UnixMilli()
	m.broadcastLocked("findings_updated", m.run)
	return copyRun(m.run), nil
}

const structuredFindingsPromptSuffix = "\n\nCRITICAL READ-ONLY RULE: You are conducting a read-only code review. NEVER modify, write, or delete any files, and NEVER run `git checkout`, `git restore`, `git reset`, `git stash`, `git clean`, or any mutating git command on the working tree.\n\nAt the end of your analysis, if you identified concrete issues, risks, or questions anchored to specific files, append a fenced JSON block labeled `px0-findings` containing an array of objects with fields: `severity` (`blocker`, `warning`, `question`, or `nit`), `path` (repo-relative file path), `line` (integer line number), `title` (concise summary), `body` (why it matters), and `suggestedFix` (concrete instruction to fix it). Only include high-signal, verified items."

var (
	reFindingsFence = regexp.MustCompile("(?s)```(?:px0-findings|json)\\s*(\\[.*?\\])\\s*```")
	reLineCitation  = regexp.MustCompile("`([A-Za-z0-9_./-]+\\.[A-Za-z0-9]+):(\\d+)(?:-\\d+)?`")
)

func normalizeFindingSeverity(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "blocker", "critical", "high", "error", "bug":
		return "blocker"
	case "warning", "warn", "major", "medium":
		return "warning"
	case "question", "ask", "clarify":
		return "question"
	case "nit", "minor", "info", "suggestion", "low":
		return "nit"
	default:
		return "warning"
	}
}

func inferSeverityFromText(text string) string {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "blocker") || strings.Contains(lower, "critical") ||
		strings.Contains(lower, "race condition") || strings.Contains(lower, "deadlock") ||
		strings.Contains(lower, "security") || strings.Contains(lower, "panic") ||
		strings.Contains(lower, "data loss"):
		return "blocker"
	case strings.Contains(lower, "?") && (strings.Contains(lower, "why ") || strings.Contains(lower, "should ") || strings.Contains(lower, "question")):
		return "question"
	case strings.Contains(lower, "nit") || strings.Contains(lower, "minor"):
		return "nit"
	default:
		return "warning"
	}
}

func extractFindingsFromReply(stageID, stageTitle, reply string) []ReviewFinding {
	reply = strings.TrimSpace(reply)
	if reply == "" {
		return nil
	}

	// 1. Prefer structured ```px0-findings [...] ``` JSON block
	if matches := reFindingsFence.FindAllStringSubmatch(reply, -1); len(matches) > 0 {
		for i := len(matches) - 1; i >= 0; i-- {
			var raw []struct {
				Severity     string `json:"severity"`
				Path         string `json:"path"`
				Line         int    `json:"line"`
				Title        string `json:"title"`
				Body         string `json:"body"`
				SuggestedFix string `json:"suggestedFix"`
			}
			if err := json.Unmarshal([]byte(matches[i][1]), &raw); err == nil {
				var out []ReviewFinding
				for idx, item := range raw {
					p := strings.TrimSpace(item.Path)
					title := strings.TrimSpace(item.Title)
					body := strings.TrimSpace(item.Body)
					if p == "" || (title == "" && body == "") {
						continue
					}
					if title == "" {
						title = truncateInsightText(body, 72)
					}
					ln := item.Line
					if ln < 1 {
						ln = 1
					}
					out = append(out, ReviewFinding{
						ID:           fmt.Sprintf("f-%s-%d", stageID, idx+1),
						StageID:      stageID,
						StageTitle:   stageTitle,
						Severity:     normalizeFindingSeverity(item.Severity),
						Path:         filepath.ToSlash(strings.TrimPrefix(p, "./")),
						Line:         ln,
						Title:        title,
						Body:         body,
						SuggestedFix: strings.TrimSpace(item.SuggestedFix),
					})
				}
				return out
			}
		}
	}

	// 2. Fallback: parse markdown bullets citing `path/to/file.ext:line`
	var out []ReviewFinding
	seen := make(map[string]bool)
	for _, rawLine := range strings.Split(reply, "\n") {
		line := strings.TrimSpace(rawLine)
		if !strings.HasPrefix(line, "- ") && !strings.HasPrefix(line, "* ") {
			continue
		}
		m := reLineCitation.FindStringSubmatch(line)
		if len(m) != 3 {
			continue
		}
		p := filepath.ToSlash(strings.TrimPrefix(m[1], "./"))
		ln := 1
		_, _ = fmt.Sscanf(m[2], "%d", &ln)
		if ln < 1 {
			ln = 1
		}
		key := fmt.Sprintf("%s:%d", p, ln)
		if seen[key] {
			continue
		}
		seen[key] = true
		body := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(line, "- "), "* "))
		out = append(out, ReviewFinding{
			ID:         fmt.Sprintf("f-%s-%d", stageID, len(out)+1),
			StageID:    stageID,
			StageTitle: stageTitle,
			Severity:   inferSeverityFromText(body),
			Path:       p,
			Line:       ln,
			Title:      truncateInsightText(body, 72),
			Body:       body,
		})
		if len(out) >= 12 {
			break
		}
	}
	return out
}

func mergeStageFindings(existing []ReviewFinding, stageID string, fresh []ReviewFinding) []ReviewFinding {
	out := make([]ReviewFinding, 0, len(existing)+len(fresh))
	for _, f := range existing {
		if f.StageID != stageID {
			out = append(out, f)
		}
	}
	out = append(out, fresh...)
	return out
}

func (s *Server) handleReviewFindingDismiss(w http.ResponseWriter, r *http.Request) {
	if !localPost(w, r) {
		return
	}
	if s.reviewFlow == nil {
		fail(w, http.StatusServiceUnavailable, "review workflow not available")
		return
	}
	var body struct {
		ID        string `json:"id"`
		Dismissed bool   `json:"dismissed"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.ID) == "" {
		fail(w, http.StatusBadRequest, "invalid finding id")
		return
	}
	run, err := s.reviewFlow.SetFindingDismissed(body.ID, body.Dismissed)
	if err != nil {
		fail(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true, "run": run})
}

func (s *Server) handleReviewWorkflowStatus(w http.ResponseWriter, r *http.Request) {
	if s.reviewFlow == nil {
		fail(w, http.StatusServiceUnavailable, "review workflow unavailable")
		return
	}
	writeJSON(w, map[string]any{
		"run":    s.reviewFlow.getRun(),
		"config": s.reviewFlow.getConfig(),
	})
}

func (s *Server) handleReviewWorkflowStream(w http.ResponseWriter, r *http.Request) {
	if s.reviewFlow == nil {
		fail(w, http.StatusServiceUnavailable, "review workflow unavailable")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming unsupported", http.StatusInternalServerError)
		return
	}

	ch, unsub := s.reviewFlow.subscribe()
	defer unsub()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// Send initial state snapshot
	currentRun := s.reviewFlow.getRun()
	if runData, err := json.Marshal(currentRun); err == nil {
		fmt.Fprintf(w, "event: snapshot\ndata: %s\n\n", runData)
		flusher.Flush()
	}

	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.streamsDone:
			return
		case ev, open := <-ch:
			if !open {
				return
			}
			if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Name, ev.Data); err != nil {
				return
			}
			flusher.Flush()
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// ---------------------------------------------------------------- Review Walkthrough & Understanding

// ChangedSymbol represents an actual function, type, class, or section added/modified/deleted in a diff.
type ChangedSymbol struct {
	Name   string `json:"name"`
	Kind   string `json:"kind"`   // "func", "type", "class", "section", "selector"
	Action string `json:"action"` // "added", "modified", "deleted"
	Line   int    `json:"line"`
}

// ReviewCommitInfo is a compact commit entry for the Review Overview.
type ReviewCommitInfo struct {
	SHA     string `json:"sha"`
	Subject string `json:"subject"`
}

// ReviewWalkthroughFile holds one file's diff hunks and extracted structural understanding.
type ReviewWalkthroughFile struct {
	Path          string               `json:"path"`
	Status        string               `json:"status"` // "M", "A", "D"
	Additions     int                  `json:"additions"`
	Deletions     int                  `json:"deletions"`
	Diff          string               `json:"diff"`
	Hunks         []render.DiffHunk    `json:"hunks"`
	Symbols       []ChangedSymbol      `json:"symbols,omitempty"`
	Understanding *ReviewUnderstanding `json:"understanding"`
}

// ReviewUnderstanding aggregates fast returns, edge cases, and core logic blocks.
type ReviewUnderstanding struct {
	Summary     string            `json:"summary"`
	FastReturns []CodeInsightItem `json:"fastReturns"`
	EdgeCases   []CodeInsightItem `json:"edgeCases"`
	CoreLogic   []CodeInsightItem `json:"coreLogic"`
}

// CodeInsightItem represents a surfaced guard, edge case, or core code block.
type CodeInsightItem struct {
	Line        int    `json:"line"`
	EndLine     int    `json:"endLine,omitempty"`
	Kind        string `json:"kind"` // "guard", "nil_check", "auth", "validation", "cache", "error", "timeout", "panic", "fallback", "core", "function"
	Text        string `json:"text"`
	Explanation string `json:"explanation"`
}

// ReviewWalkthroughResponse is the response payload for /api/review/walkthrough.
type ReviewWalkthroughResponse struct {
	Files          []ReviewWalkthroughFile `json:"files"`
	TotalFiles     int                     `json:"totalFiles"`
	TotalAdditions int                     `json:"totalAdditions"`
	TotalDeletions int                     `json:"totalDeletions"`
	BaseRef        string                  `json:"baseRef"`
	HeadRef        string                  `json:"headRef"`
	HeadSHA        string                  `json:"headSha,omitempty"`
	PRMode         bool                    `json:"prMode"`
	Title          string                  `json:"title,omitempty"`
	Commits        []ReviewCommitInfo      `json:"commits,omitempty"`
}

var (
	reReturn     = regexp.MustCompile(`(?i)\b(?:return|continue|break|throw|reject|goto)\b`)
	reNilCheck   = regexp.MustCompile(`(?i)(?:==\s*nil|!=\s*nil|===?\s*null|!==?\s*null|===?\s*undefined|!==?\s*undefined|!\w+)`)
	reAuth       = regexp.MustCompile(`(?i)(?:auth|permission|forbidden|unauthorized|token|credential|denied|role|secret|allow)`)
	reValidation = regexp.MustCompile(`(?i)(?:validate|invalid|required|missing|empty|len\(|<=?\s*0|>=?\s*0|bounds|overflow)`)
	reCache      = regexp.MustCompile(`(?i)(?:cache|hit|cached|memo|idempotent|existing|found)`)
	reError      = regexp.MustCompile(`(?i)(?:err\s*!=\s*nil|errors\.New|fmt\.Errorf|new\s+Error|Exception|failed|failure)`)
	reTimeout    = regexp.MustCompile(`(?i)(?:timeout|timed out|ctx\.Done\(\)|DeadlineExceeded|Canceled|expired)`)
	reFallback   = regexp.MustCompile(`(?i)(?:fallback|default:|recover\(\)|except\s*:|catch\s*\()`)
	rePanic      = regexp.MustCompile(`(?i)(?:panic\(|fatal\(|fatalf\(|assert\()`)
	reFuncDef    = regexp.MustCompile(`(?i)\b(?:func\s+|function\s+|class\s+|def\s+|type\s+\w+\s+(?:struct|interface))\b`)

	// Symbol extraction regexes across common languages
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
	reHunkCtx     = regexp.MustCompile(`^@@[^@]+@@\s*(.+)$`)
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
			return truncateInsightText(m[1], 48), "section"
		}
	case ".css", ".scss":
		// Only match top-level (non-indented) selectors to avoid noise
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

// extractChangedSymbols extracts real functions, types, classes, or sections added/modified/deleted in a file's hunks.
func extractChangedSymbols(rel string, hunks []render.DiffHunk) []ChangedSymbol {
	ext := strings.ToLower(filepath.Ext(rel))
	type entry struct {
		sym ChangedSymbol
	}
	byName := make(map[string]*entry)
	var order []string

	record := func(name, kind, action string, line int) {
		if name == "" {
			return
		}
		if existing, ok := byName[name]; ok {
			// If a symbol was both deleted and added, it was modified in place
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

		// Also capture enclosing symbol from git hunk section (@@ -a,b +c,d @@ func Foo)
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

func reviewCommitList(root, baseRef, headRef string) []ReviewCommitInfo {
	if !gitAvailable(root) {
		return nil
	}
	revRange := ""
	if baseRef != "" && headRef != "" && headRef != "working-tree" {
		revRange = baseRef + ".." + headRef
	} else {
		revRange = "-n 5"
	}
	args := []string{"-C", root, "log", "--format=%h%x00%s", "-n", "10"}
	if revRange != "-n 5" {
		args = append(args, revRange)
	} else {
		args = []string{"-C", root, "log", "--format=%h%x00%s", "-n", "5"}
	}
	out, err := exec.Command("git", args...).Output()
	if err != nil {
		return nil
	}
	var commits []ReviewCommitInfo
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\x00", 2)
		if len(parts) == 2 {
			commits = append(commits, ReviewCommitInfo{SHA: parts[0], Subject: parts[1]})
		}
	}
	return commits
}

func truncateInsightText(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) > max {
		return s[:max-3] + "..."
	}
	return s
}

func pluralS(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

// extractCodeUnderstanding parses diff hunks to surface guard bailouts, edge cases, and core logic.
func extractCodeUnderstanding(rel string, hunks []render.DiffHunk) *ReviewUnderstanding {
	und := &ReviewUnderstanding{
		FastReturns: []CodeInsightItem{},
		EdgeCases:   []CodeInsightItem{},
		CoreLogic:   []CodeInsightItem{},
	}
	if len(hunks) == 0 {
		und.Summary = "No modifications in this file."
		return und
	}

	type rowInfo struct {
		row render.DiffRow
	}
	var addedRows []rowInfo
	for _, h := range hunks {
		for _, r := range h.Rows {
			if r.Type == "add" {
				addedRows = append(addedRows, rowInfo{row: r})
			}
		}
	}

	if len(addedRows) == 0 {
		und.Summary = "Only line deletions or unmodified context in this file."
		return und
	}

	for i := 0; i < len(addedRows); i++ {
		cur := addedRows[i].row
		txt := strings.TrimSpace(cur.Text)
		if txt == "" || strings.HasPrefix(txt, "//") || strings.HasPrefix(txt, "/*") || strings.HasPrefix(txt, "*") {
			continue
		}

		hasReturnInside := reReturn.MatchString(txt)
		blockHasReturn := hasReturnInside
		if !hasReturnInside && (strings.HasPrefix(txt, "if ") || strings.HasPrefix(txt, "if(")) {
			for j := i + 1; j < len(addedRows) && j <= i+3; j++ {
				nextTxt := strings.TrimSpace(addedRows[j].row.Text)
				if reReturn.MatchString(nextTxt) {
					blockHasReturn = true
					break
				}
				if strings.Contains(nextTxt, "}") {
					break
				}
			}
		}

		// 1. Error & failure edge cases
		if reError.MatchString(txt) || (blockHasReturn && strings.Contains(txt, "err")) {
			expl := "Error check and failure propagation"
			if strings.Contains(txt, "fmt.Errorf") || strings.Contains(txt, "errors.New") {
				expl = "Constructs and returns explicit error"
			}
			und.EdgeCases = append(und.EdgeCases, CodeInsightItem{
				Line:        cur.NewLine,
				Kind:        "error",
				Text:        truncateInsightText(txt, 90),
				Explanation: expl,
			})
			continue
		}

		if reTimeout.MatchString(txt) {
			und.EdgeCases = append(und.EdgeCases, CodeInsightItem{
				Line:        cur.NewLine,
				Kind:        "timeout",
				Text:        truncateInsightText(txt, 90),
				Explanation: "Context deadline or timeout handler",
			})
			continue
		}

		if rePanic.MatchString(txt) {
			und.EdgeCases = append(und.EdgeCases, CodeInsightItem{
				Line:        cur.NewLine,
				Kind:        "panic",
				Text:        truncateInsightText(txt, 90),
				Explanation: "Assertion failure or unrecoverable panic exit",
			})
			continue
		}

		if reFallback.MatchString(txt) {
			und.EdgeCases = append(und.EdgeCases, CodeInsightItem{
				Line:        cur.NewLine,
				Kind:        "fallback",
				Text:        truncateInsightText(txt, 90),
				Explanation: "Fallback resilience path on unexpected state",
			})
			continue
		}

		// 2. Fast returns & bailouts
		if blockHasReturn {
			kind := "guard"
			expl := "Early return guard clause"

			if reAuth.MatchString(txt) {
				kind = "auth"
				expl = "Authorization or access check guard"
			} else if reNilCheck.MatchString(txt) {
				kind = "nil_check"
				expl = "Nil / null guard preventing panic on invalid reference"
			} else if reCache.MatchString(txt) {
				kind = "cache"
				expl = "Fast-path cache or idempotent shortcut"
			} else if reValidation.MatchString(txt) {
				kind = "validation"
				expl = "Input boundary or parameter validation bailout"
			}

			und.FastReturns = append(und.FastReturns, CodeInsightItem{
				Line:        cur.NewLine,
				Kind:        kind,
				Text:        truncateInsightText(txt, 90),
				Explanation: expl,
			})
			continue
		}

		// 3. Core logic declarations
		if reFuncDef.MatchString(txt) {
			und.CoreLogic = append(und.CoreLogic, CodeInsightItem{
				Line:        cur.NewLine,
				Kind:        "function",
				Text:        truncateInsightText(txt, 90),
				Explanation: "Introduces or updates functional declaration",
			})
		}
	}

	return und
}

// handleReviewWalkthrough delivers file diffs and extracted understanding for the Review Walkthrough.
func (s *Server) handleReviewWalkthrough(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		fail(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	root := s.ix.Root()
	diffBase := s.getDiffBase()
	prHeadSHA := s.getPRHeadSHA()
	var (
		walkthroughFiles = []ReviewWalkthroughFile{}
		baseRef          = diffBase
		headRef          = "working-tree"
		isPR             = s.pr != nil && prHeadSHA != ""
		isUnpushedRange  = false
		totalAdditions   = 0
		totalDeletions   = 0
	)

	type targetFile struct {
		path   string
		status string
	}
	var targets []targetFile

	if isPR {
		baseRef = diffBase
		headRef = prHeadSHA
		for path, status := range s.ix.PRFiles() {
			targets = append(targets, targetFile{path: path, status: status})
		}
	} else {
		statusMap := s.ix.GitStatusMap()
		for path, status := range statusMap {
			targets = append(targets, targetFile{path: path, status: status})
		}

		// If the working tree is clean, review unpushed commits ahead of the
		// branch's upstream (@{u}..HEAD) when any exist. Otherwise leave empty.
		if len(targets) == 0 && gitAvailable(root) {
			if upstream := gitUpstreamRef(root); upstream != "" {
				if ahead, _, hasUpstream := gitAheadBehind(root); hasUpstream && ahead > 0 {
					if cfList := gitRangeFiles(root, upstream, "HEAD"); len(cfList) > 0 {
						baseRef = upstream
						headRef = "HEAD"
						isUnpushedRange = true
						for _, cf := range cfList {
							targets = append(targets, targetFile{path: cf.Path, status: cf.Status})
						}
					}
				}
			}
		}
	}

	sort.Slice(targets, func(i, j int) bool {
		return targets[i].path < targets[j].path
	})

	for _, target := range targets {
		var diffText string
		if isPR {
			diffText = gitDiffBetween(root, target.path, diffBase, prHeadSHA)
			if diffText == "" {
				diffText = gitDiffAgainst(root, target.path, diffBase)
			}
		} else if isUnpushedRange {
			diffText = gitDiffBetween(root, target.path, baseRef, "HEAD")
		} else {
			diffText = gitDiffAgainst(root, target.path, baseRef)
		}

		if diffText == "" {
			continue
		}

		hunks := render.HighlightDiff(target.path, diffText)
		addCount, delCount := 0, 0
		for _, h := range hunks {
			for _, row := range h.Rows {
				if row.Type == "add" {
					addCount++
				} else if row.Type == "del" {
					delCount++
				}
			}
		}

		totalAdditions += addCount
		totalDeletions += delCount
		symbols := extractChangedSymbols(target.path, hunks)
		und := extractCodeUnderstanding(target.path, hunks)
		if len(symbols) > 0 {
			names := make([]string, 0, min(len(symbols), 4))
			for _, sym := range symbols {
				if len(names) < 4 {
					names = append(names, sym.Name)
				}
			}
			und.Summary = "Touches " + strings.Join(names, ", ")
			if len(symbols) > 4 {
				und.Summary += fmt.Sprintf(" (+%d more)", len(symbols)-4)
			}
		} else {
			und.Summary = fmt.Sprintf("+%d / -%d lines", addCount, delCount)
		}

		walkthroughFiles = append(walkthroughFiles, ReviewWalkthroughFile{
			Path:          target.path,
			Status:        target.status,
			Additions:     addCount,
			Deletions:     delCount,
			Diff:          diffText,
			Hunks:         hunks,
			Symbols:       symbols,
			Understanding: und,
		})
	}

	commits := reviewCommitList(root, baseRef, headRef)
	title := ""
	if isPR && s.pr != nil {
		s.pr.mu.Lock()
		title = s.pr.meta.Title
		s.pr.mu.Unlock()
	} else if len(commits) > 0 {
		title = commits[0].Subject
	}

	writeJSON(w, ReviewWalkthroughResponse{
		Files:          walkthroughFiles,
		TotalFiles:     len(walkthroughFiles),
		TotalAdditions: totalAdditions,
		TotalDeletions: totalDeletions,
		BaseRef:        baseRef,
		HeadRef:        headRef,
		HeadSHA:        gitHeadSHA(root),
		PRMode:         isPR,
		Title:          title,
		Commits:        commits,
	})
}
