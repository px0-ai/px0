package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"px0/internal/render"
)

func TestReviewWorkflowDefaults(t *testing.T) {
	defs := defaultWorkflows()
	if len(defs) == 0 {
		t.Fatal("expected default workflows, got none")
	}

	standard := defs[0]
	if standard.ID != "standard" {
		t.Fatalf("expected first workflow to be 'standard', got %q", standard.ID)
	}
	if len(standard.Stages) != 4 {
		t.Fatalf("expected standard workflow to have 4 stages, got %d", len(standard.Stages))
	}
	for i, st := range standard.Stages {
		if st.Title == "" || st.Prompt == "" || st.Question == "" {
			t.Fatalf("stage %d in standard workflow is missing required fields: %+v", i, st)
		}
	}
}

func TestReviewWorkflowConfigEndpoints(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	// GET config
	req := httptest.NewRequest(http.MethodGet, "/api/review-workflow/config", nil)
	rec := httptest.NewRecorder()
	s.handleReviewWorkflowConfig(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	var cfg ReviewWorkflowConfig
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("failed to parse json response: %v", err)
	}
	if len(cfg.Workflows) == 0 {
		t.Fatal("expected workflows in config response")
	}

	// POST new config
	customCfg := ReviewWorkflowConfig{
		Workflows: []ReviewWorkflowDef{
			{
				ID:   "custom",
				Name: "Custom Test Flow",
				Stages: []ReviewStageDef{
					{
						ID:       "s1",
						Title:    "Custom Stage 1",
						Question: "Question 1?",
						Prompt:   "Prompt 1",
					},
				},
			},
		},
		ActiveID: "custom",
	}
	data, _ := json.Marshal(customCfg)
	postReq := httptest.NewRequest(http.MethodPost, "/api/review-workflow/config", bytes.NewReader(data))
	postReq.Host = "127.0.0.1:7777"
	postReq.Header.Set("Origin", "http://127.0.0.1:7777")
	postRec := httptest.NewRecorder()
	s.handleReviewWorkflowConfig(postRec, postReq)
	if postRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on config update, got %d: %s", postRec.Code, postRec.Body.String())
	}

	// Verify on-disk write
	p := filepath.Join(tmp, ".px0", "workflows.json")
	if _, err := os.Stat(p); os.IsNotExist(err) {
		t.Fatalf("expected config file to be written at %s", p)
	}
}

func TestReviewWorkflowStatusAndStop(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	// Status before any run
	req := httptest.NewRequest(http.MethodGet, "/api/review-workflow/status", nil)
	rec := httptest.NewRecorder()
	s.handleReviewWorkflowStatus(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	// Stop when idle returns 200
	stopReq := httptest.NewRequest(http.MethodPost, "/api/review-workflow/stop", nil)
	stopReq.Host = "127.0.0.1:7777"
	stopReq.Header.Set("Origin", "http://127.0.0.1:7777")
	stopRec := httptest.NewRecorder()
	s.handleReviewWorkflowStop(stopRec, stopReq)
	if stopRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on stop, got %d", stopRec.Code)
	}
}

func TestReviewWorkflowRunEndpoint(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	body, _ := json.Marshal(map[string]any{
		"workflowId": "standard",
		"stageIndex": 0,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/review-workflow/run", bytes.NewReader(body))
	req.Host = "127.0.0.1:7777"
	req.Header.Set("Origin", "http://127.0.0.1:7777")
	rec := httptest.NewRecorder()
	s.handleReviewWorkflowRun(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on run, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestReviewWorkflowConfigCorruptAndSaveValidation(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	// Create corrupt workflows.json
	workflowDir := filepath.Join(tmp, ".px0")
	if err := os.MkdirAll(workflowDir, 0755); err != nil {
		t.Fatalf("failed to create dir: %v", err)
	}
	corruptPath := filepath.Join(workflowDir, "workflows.json")
	if err := os.WriteFile(corruptPath, []byte("invalid json {{{"), 0644); err != nil {
		t.Fatalf("failed to write corrupt config: %v", err)
	}

	// Loading corrupt config should fallback to default workflows
	loaded := s.reviewFlow.loadConfig()
	if len(loaded.Workflows) == 0 || loaded.ActiveID != "standard" {
		t.Fatalf("expected fallback to default workflows on corrupt config, got %+v", loaded)
	}

	// Save empty workflow config should fail validation
	emptyCfg := ReviewWorkflowConfig{Workflows: []ReviewWorkflowDef{}}
	err := s.reviewFlow.saveConfig(emptyCfg)
	if err == nil {
		t.Fatal("expected error when saving empty workflow config")
	}
}

func TestReviewWorkflowRunAndOrchestration(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)
	a, err := newAgentManager(tmp, "echo {prompt}", nil)
	if err != nil {
		t.Fatalf("failed to create agent manager: %v", err)
	}
	s.SetAgent(a)

	customCfg := ReviewWorkflowConfig{
		Workflows: []ReviewWorkflowDef{
			{
				ID:   "test-flow",
				Name: "Test Flow",
				Stages: []ReviewStageDef{
					{
						ID:                  "stg1",
						Title:               "Stage 1",
						Question:            "Question 1?",
						Prompt:              "Prompt 1",
						PassPreviousContext: false,
					},
					{
						ID:                  "stg2",
						Title:               "Stage 2",
						Question:            "Question 2?",
						Prompt:              "Prompt 2",
						PassPreviousContext: true,
					},
				},
			},
		},
		ActiveID: "test-flow",
	}
	if err := s.reviewFlow.saveConfig(customCfg); err != nil {
		t.Fatalf("failed to save config: %v", err)
	}

	// Start workflow run
	run, err := s.reviewFlow.Run("test-flow", 0)
	if err != nil {
		t.Fatalf("failed to start workflow: %v", err)
	}
	if run == nil || run.Status != "running" {
		t.Fatalf("expected running status, got %+v", run)
	}

	// Simulate completing thread turns in background for stages
	longReply := strings.Repeat("X", 2000)
	done := make(chan struct{})

	go func() {
		defer close(done)
		for i := 0; i < 100; i++ {
			time.Sleep(20 * time.Millisecond)
			r := s.reviewFlow.getRun()
			if r == nil {
				continue
			}

			// Complete stage 0 turn
			if len(r.Stages) > 0 && r.Stages[0].ThreadID != "" && r.Stages[0].Status == "running" {
				stg0Thread := s.threads.Get(r.Stages[0].ThreadID)
				if stg0Thread != nil && stg0Thread.running() {
					s.threads.mu.Lock()
					stg0Thread.Turns[len(stg0Thread.Turns)-1].Running = false
					stg0Thread.Turns[len(stg0Thread.Turns)-1].Reply = longReply
					s.threads.publishThreadLocked(stg0Thread)
					s.threads.mu.Unlock()
				}
			}

			// Complete stage 1 turn
			if len(r.Stages) > 1 && r.Stages[1].ThreadID != "" && r.Stages[1].Status == "running" {
				stg1Thread := s.threads.Get(r.Stages[1].ThreadID)
				if stg1Thread != nil && stg1Thread.running() {
					s.threads.mu.Lock()
					stg1Thread.Turns[len(stg1Thread.Turns)-1].Running = false
					stg1Thread.Turns[len(stg1Thread.Turns)-1].Reply = "Stage 2 done"
					s.threads.publishThreadLocked(stg1Thread)
					s.threads.mu.Unlock()
				}
			}

			if r.Status == "completed" {
				return
			}
		}
	}()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for workflow completion")
	}

	finalRun := s.reviewFlow.getRun()
	if finalRun.Status != "completed" {
		t.Fatalf("expected run status completed, got %s", finalRun.Status)
	}

	// Verify context passing in stage 2 prompt
	stg1Thread := s.threads.Get(finalRun.Stages[1].ThreadID)
	if stg1Thread == nil || len(stg1Thread.Turns) == 0 {
		t.Fatal("expected stage 2 thread to exist")
	}
	stg2Prompt := stg1Thread.Turns[0].Prompt
	if !strings.Contains(stg2Prompt, "Context from previous review stage (Stage 1):") {
		t.Fatalf("expected stage 2 prompt to include previous context, got %s", stg2Prompt)
	}
}

func TestReviewWorkflowRunUnknownIDAndNilThreads(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	// Run with unknown ID falls back to first workflow definition
	run, err := s.reviewFlow.Run("non-existent-id", 0)
	if err != nil {
		t.Fatalf("expected fallback for unknown workflow id, got error: %v", err)
	}
	if run.WorkflowID != "standard" {
		t.Fatalf("expected workflow standard, got %s", run.WorkflowID)
	}

	// Since s.threads is nil, orchestration should mark stage as failed
	time.Sleep(50 * time.Millisecond)
	updatedRun := s.reviewFlow.getRun()
	if updatedRun.Stages[0].Status != "failed" {
		t.Fatalf("expected stage status failed when threads system is nil, got %s", updatedRun.Stages[0].Status)
	}
	if !strings.Contains(updatedRun.Stages[0].Error, "AI thread system not available") {
		t.Fatalf("expected AI thread system not available error, got %s", updatedRun.Stages[0].Error)
	}
}

func TestReviewWorkflowStopActiveRun(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)
	a, err := newAgentManager(tmp, "echo {prompt}", nil)
	if err != nil {
		t.Fatalf("failed to create agent manager: %v", err)
	}
	s.SetAgent(a)

	run, err := s.reviewFlow.Run("standard", 0)
	if err != nil {
		t.Fatalf("failed to start workflow: %v", err)
	}
	if run.Status != "running" {
		t.Fatalf("expected run status running, got %s", run.Status)
	}

	time.Sleep(50 * time.Millisecond)

	stoppedRun, err := s.reviewFlow.Stop()
	if err != nil {
		t.Fatalf("failed to stop run: %v", err)
	}
	if stoppedRun.Status != "stopped" {
		t.Fatalf("expected run status stopped, got %s", stoppedRun.Status)
	}
}

func TestReviewWorkflowSSEStreamAndNilManager(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req := httptest.NewRequest(http.MethodGet, "/api/review-workflow/stream", nil).WithContext(ctx)
	rec := httptest.NewRecorder()

	go s.handleReviewWorkflowStream(rec, req)

	time.Sleep(50 * time.Millisecond)
	cancel()

	body := rec.Body.String()
	if !strings.Contains(body, "event: snapshot") {
		t.Fatalf("expected stream to contain initial event: snapshot, got: %s", body)
	}

	// Test nil reviewFlow handler guard
	sNil := &Server{}
	recNil := httptest.NewRecorder()
	reqNil := httptest.NewRequest(http.MethodGet, "/api/review-workflow/config", nil)
	sNil.handleReviewWorkflowConfig(recNil, reqNil)
	if recNil.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for nil reviewFlow, got %d", recNil.Code)
	}
}

func TestReviewWorkflowHTTPHandlerValidation(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	// Method not allowed on config handler
	reqMethod := httptest.NewRequest(http.MethodDelete, "/api/review-workflow/config", nil)
	recMethod := httptest.NewRecorder()
	s.handleReviewWorkflowConfig(recMethod, reqMethod)
	if recMethod.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 Method Not Allowed, got %d", recMethod.Code)
	}

	// Post invalid JSON to config
	badJSONReq := httptest.NewRequest(http.MethodPost, "/api/review-workflow/config", strings.NewReader("bad json"))
	badJSONReq.Host = "127.0.0.1:7777"
	badJSONReq.Header.Set("Origin", "http://127.0.0.1:7777")
	badJSONRec := httptest.NewRecorder()
	s.handleReviewWorkflowConfig(badJSONRec, badJSONReq)
	if badJSONRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 Bad Request, got %d", badJSONRec.Code)
	}
}

func TestExtractCodeUnderstanding(t *testing.T) {
	hunks := []render.DiffHunk{
		{
			OldStart: 10,
			NewStart: 10,
			Section:  "func ProcessRequest",
			Rows: []render.DiffRow{
				{Type: "ctx", OldLine: 10, NewLine: 10, Text: "func ProcessRequest(req *Request) error {"},
				{Type: "add", NewLine: 11, Text: "\tif req == nil {"},
				{Type: "add", NewLine: 12, Text: "\t\treturn ErrNilRequest"},
				{Type: "add", NewLine: 13, Text: "\t}"},
				{Type: "add", NewLine: 14, Text: "\tif !user.HasPermission(\"admin\") {"},
				{Type: "add", NewLine: 15, Text: "\t\treturn ErrForbidden"},
				{Type: "add", NewLine: 16, Text: "\t}"},
				{Type: "add", NewLine: 17, Text: "\tres, err := db.Query()"},
				{Type: "add", NewLine: 18, Text: "\tif err != nil {"},
				{Type: "add", NewLine: 19, Text: "\t\treturn fmt.Errorf(\"failed to query: %w\", err)"},
				{Type: "add", NewLine: 20, Text: "\t}"},
				{Type: "add", NewLine: 21, Text: "\tcache.Set(res)"},
				{Type: "ctx", OldLine: 11, NewLine: 22, Text: "\treturn nil"},
			},
		},
	}

	und := extractCodeUnderstanding("service.go", hunks)
	if und == nil {
		t.Fatal("expected non-nil understanding")
	}

	// Should detect fast returns (nil check & auth check)
	if len(und.FastReturns) == 0 {
		t.Fatalf("expected fast returns to be detected, got 0")
	}
	hasNil := false
	hasAuth := false
	for _, fr := range und.FastReturns {
		if fr.Kind == "nil_check" {
			hasNil = true
		}
		if fr.Kind == "auth" {
			hasAuth = true
		}
	}
	if !hasNil {
		t.Errorf("expected nil_check fast return, got: %+v", und.FastReturns)
	}
	if !hasAuth {
		t.Errorf("expected auth fast return, got: %+v", und.FastReturns)
	}

	// Should detect edge case (error check)
	if len(und.EdgeCases) == 0 {
		t.Fatalf("expected edge cases to be detected, got 0")
	}
	hasErr := false
	for _, ec := range und.EdgeCases {
		if ec.Kind == "error" {
			hasErr = true
		}
	}
	if !hasErr {
		t.Errorf("expected error edge case, got: %+v", und.EdgeCases)
	}

	// Should have generated summary
	if und.Summary == "" {
		t.Errorf("expected non-empty summary")
	}
}

func TestReviewWalkthroughEndpoint(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)

	req := httptest.NewRequest(http.MethodGet, "/api/review/walkthrough", nil)
	rec := httptest.NewRecorder()
	s.handleReviewWalkthrough(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp ReviewWalkthroughResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}

	if resp.Files == nil {
		t.Fatalf("expected non-nil files array")
	}
}

func TestReviewWalkthroughCleanRepoAndUnpushedRange(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not in PATH")
	}

	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	// Set up a bare upstream remote and a local clone with one initial commit pushed.
	remote := t.TempDir()
	runGit(remote, "init", "--bare")

	local := t.TempDir()
	runGit(local, "init")
	runGit(local, "remote", "add", "origin", remote)
	if err := os.WriteFile(filepath.Join(local, "a.go"), []byte("package p\n\nfunc A() int { return 1 }\n"), 0644); err != nil {
		t.Fatal(err)
	}
	runGit(local, "add", ".")
	runGit(local, "commit", "-m", "initial commit")
	runGit(local, "push", "-u", "origin", "HEAD")

	// 1. Clean repo synced with upstream: walkthrough should return 0 files (no HEAD~1..HEAD fallback).
	ix := NewIndex(local)
	ix.Build()
	s := NewServer(ix, nil)

	req := httptest.NewRequest(http.MethodGet, "/api/review/walkthrough", nil)
	rec := httptest.NewRecorder()
	s.handleReviewWalkthrough(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
	}
	var cleanResp ReviewWalkthroughResponse
	if err := json.NewDecoder(rec.Body).Decode(&cleanResp); err != nil {
		t.Fatal(err)
	}
	if len(cleanResp.Files) != 0 {
		t.Fatalf("expected 0 files on clean synced repo, got %d (%+v)", len(cleanResp.Files), cleanResp.Files)
	}

	// 2. Add a local unpushed commit: walkthrough should diff upstream..HEAD.
	if err := os.WriteFile(filepath.Join(local, "a.go"), []byte("package p\n\nfunc A() int { return 2 }\n"), 0644); err != nil {
		t.Fatal(err)
	}
	runGit(local, "add", "a.go")
	runGit(local, "commit", "-m", "unpushed change")
	ix.UpdateGitStatus()

	rec2 := httptest.NewRecorder()
	s.handleReviewWalkthrough(rec2, httptest.NewRequest(http.MethodGet, "/api/review/walkthrough", nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d: %s", rec2.Code, rec2.Body.String())
	}
	var unpushedResp ReviewWalkthroughResponse
	if err := json.NewDecoder(rec2.Body).Decode(&unpushedResp); err != nil {
		t.Fatal(err)
	}
	if len(unpushedResp.Files) != 1 || unpushedResp.Files[0].Path != "a.go" {
		t.Fatalf("expected 1 unpushed file a.go, got %+v", unpushedResp.Files)
	}
	if unpushedResp.HeadRef != "HEAD" {
		t.Fatalf("expected headRef HEAD, got %q", unpushedResp.HeadRef)
	}
}

func TestReviewWorkflowFailureStatusAndSSEPayload(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)
	defer s.EndStreams()

	ch, unsub := s.reviewFlow.subscribe()
	defer unsub()

	run, err := s.reviewFlow.Run("standard", 0)
	if err != nil {
		t.Fatalf("Run() error: %v", err)
	}

	var gotStageFailed bool
	var gotRunCompleted bool
	deadline := time.After(2 * time.Second)
	for !gotStageFailed {
		select {
		case ev := <-ch:
			if ev.Name == "run_completed" {
				gotRunCompleted = true
			}
			if ev.Name == "stage_failed" {
				gotStageFailed = true
				var payload struct {
					RunID      string            `json:"runId"`
					StageIndex int               `json:"stageIndex"`
					Stage      *ReviewStageState `json:"stage"`
				}
				if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
					t.Fatalf("failed to unmarshal stage_failed payload: %v", err)
				}
				if payload.RunID != run.ID {
					t.Fatalf("stage_failed runId = %q, want %q", payload.RunID, run.ID)
				}
				if payload.StageIndex != 0 {
					t.Fatalf("stage_failed stageIndex = %d, want 0", payload.StageIndex)
				}
				if payload.Stage == nil || payload.Stage.Status != "failed" {
					t.Fatalf("stage_failed stage = %+v, want failed", payload.Stage)
				}
			}
		case <-deadline:
			t.Fatal("timeout waiting for stage_failed event")
		}
	}

	// Drain briefly to ensure run_completed is NOT emitted after stage_failed.
	drain := time.After(50 * time.Millisecond)
	for {
		select {
		case ev := <-ch:
			if ev.Name == "run_completed" {
				gotRunCompleted = true
			}
		case <-drain:
			goto doneDrain
		}
	}
doneDrain:
	if gotRunCompleted {
		t.Fatal("unexpected run_completed event after stage failure")
	}

	finalRun := s.reviewFlow.getRun()
	if finalRun.Status != "failed" {
		t.Fatalf("run status = %q, want failed", finalRun.Status)
	}
}

func TestReviewWorkflowWaitForThreadTurnErrorWithReply(t *testing.T) {
	tmp := t.TempDir()
	ix := NewIndex(tmp)
	s := NewServer(ix, nil)
	defer s.EndStreams()

	a, err := newAgentManager(tmp, "echo {prompt}", nil)
	if err != nil {
		t.Fatal(err)
	}
	s.SetAgent(a)

	// Initial snapshot already finished with both partial Reply and Error
	th := &thread{
		ID: "t-init-err",
		Turns: []*threadTurn{
			{ID: 1, Reply: "partial output", Error: "exit status 1", Running: false},
		},
	}
	s.threads.mu.Lock()
	s.threads.threads[th.ID] = th
	s.threads.mu.Unlock()

	if err := s.reviewFlow.waitForThreadTurn(context.Background(), th.ID); err == nil || !strings.Contains(err.Error(), "exit status 1") {
		t.Fatalf("expected error from initial snapshot with Error+Reply, got %v", err)
	}

	// Running thread that completes with both Reply and Error
	th2 := &thread{
		ID: "t-stream-err",
		Turns: []*threadTurn{
			{ID: 1, Running: true},
		},
	}
	s.threads.mu.Lock()
	s.threads.threads[th2.ID] = th2
	s.threads.mu.Unlock()

	go func() {
		time.Sleep(20 * time.Millisecond)
		s.threads.mu.Lock()
		th2.Turns[0].Reply = "some partial text"
		th2.Turns[0].Error = "harness crashed"
		th2.Turns[0].Running = false
		s.threads.publishThreadLocked(th2)
		s.threads.mu.Unlock()
	}()

	if err := s.reviewFlow.waitForThreadTurn(context.Background(), th2.ID); err == nil || !strings.Contains(err.Error(), "harness crashed") {
		t.Fatalf("expected error from streamed thread with Error+Reply, got %v", err)
	}
}

func TestReviewWorkflowRunStopNilManagerReturns503(t *testing.T) {
	s := &Server{}

	for _, tc := range []struct {
		name    string
		path    string
		handler func(http.ResponseWriter, *http.Request)
	}{
		{"run", "/api/review-workflow/run", s.handleReviewWorkflowRun},
		{"stop", "/api/review-workflow/stop", s.handleReviewWorkflowStop},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(`{}`))
		req.Host = "127.0.0.1:7777"
		req.Header.Set("Origin", "http://127.0.0.1:7777")
		rec := httptest.NewRecorder()
		tc.handler(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s with nil reviewFlow: got %d, want 503", tc.name, rec.Code)
		}
	}
}

func TestReviewWorkflowStalenessOnNewCommit(t *testing.T) {
	dir := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit("init")
	runGit("config", "user.email", "test@example.com")
	runGit("config", "user.name", "Test User")
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\nfunc main() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	runGit("add", ".")
	runGit("commit", "-m", "initial")

	ix := NewIndex(dir)
	ix.Build()
	s := &Server{ix: ix}
	s.reviewFlow = newReviewWorkflowManager(s)

	firstHead := gitHeadSHA(dir)
	if firstHead == "" {
		t.Fatal("expected non-empty git HEAD SHA")
	}

	run, err := s.reviewFlow.Run("standard", 0)
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if run.HeadSHA != firstHead {
		t.Fatalf("expected run.HeadSHA=%q, got %q", firstHead, run.HeadSHA)
	}
	if run.Stale {
		t.Fatalf("expected fresh run not to be stale")
	}

	// Add a new commit so HEAD moves
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\nfunc main() { println(1) }\n"), 0644); err != nil {
		t.Fatal(err)
	}
	runGit("add", ".")
	runGit("commit", "-m", "second commit")
	secondHead := gitHeadSHA(dir)
	if secondHead == firstHead {
		t.Fatal("expected HEAD SHA to change after new commit")
	}

	staleRun := s.reviewFlow.getRun()
	if !staleRun.Stale {
		t.Fatalf("expected run to be marked stale after new commit")
	}
	if staleRun.CurrentHead != secondHead {
		t.Fatalf("expected CurrentHead=%q, got %q", secondHead, staleRun.CurrentHead)
	}
	if !strings.Contains(staleRun.StaleReason, shortCommitSHA(firstHead)) || !strings.Contains(staleRun.StaleReason, shortCommitSHA(secondHead)) {
		t.Fatalf("expected StaleReason to mention old and new commit SHAs, got %q", staleRun.StaleReason)
	}

	// Rerun on new commit clears staleness
	rerun, err := s.reviewFlow.Run("standard", 0)
	if err != nil {
		t.Fatalf("Rerun failed: %v", err)
	}
	if rerun.Stale {
		t.Fatalf("expected rerun not to be stale")
	}
	if rerun.HeadSHA != secondHead {
		t.Fatalf("expected rerun.HeadSHA=%q, got %q", secondHead, rerun.HeadSHA)
	}
}

func TestHandleCodeUnderstanding(t *testing.T) {
	dir := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit("init")
	runGit("config", "user.email", "test@example.com")
	runGit("config", "user.name", "Test User")

	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\nfunc StartServer() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "web", "src"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "web", "src", "main.js"), []byte("export function bootApp() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	runGit("add", ".")
	runGit("commit", "-m", "init")

	// Modify main.go so changes scope has something to show
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\nfunc StartServer() {}\nfunc NewHandler() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}

	ix := NewIndex(dir)
	ix.Build()
	s := &Server{ix: ix}

	// 1. Codebase scope
	req := httptest.NewRequest(http.MethodGet, "/api/understanding?scope=codebase", nil)
	rec := httptest.NewRecorder()
	s.handleCodeUnderstanding(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp CodeUnderstandingResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("failed to unmarshal response: %v", err)
	}
	if resp.Scope != "codebase" || resp.TotalFiles < 2 {
		t.Fatalf("unexpected codebase response: %+v", resp)
	}
	if len(resp.Entrypoints) == 0 || len(resp.Modules) == 0 || len(resp.ReadingPath) == 0 {
		t.Fatalf("expected entrypoints, modules, and readingPath to be populated: %+v", resp)
	}

	// 2. Changes scope
	req2 := httptest.NewRequest(http.MethodGet, "/api/understanding?scope=changes", nil)
	rec2 := httptest.NewRecorder()
	s.handleCodeUnderstanding(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 for changes scope, got %d", rec2.Code)
	}
	var resp2 CodeUnderstandingResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("failed to unmarshal changes response: %v", err)
	}
	if resp2.Scope != "changes" || !resp2.HasChanges || len(resp2.Changed) != 1 || resp2.Changed[0].Path != "main.go" {
		t.Fatalf("unexpected changes response: %+v", resp2)
	}
}

func TestUnderstandingPseudocodeCacheAndPrompt(t *testing.T) {
	dir := t.TempDir()
	src := "package main\n\nfunc add(a, b int) int {\n\treturn a + b\n}\n"
	if err := os.WriteFile(filepath.Join(dir, "math.go"), []byte(src), 0644); err != nil {
		t.Fatal(err)
	}
	ix := NewIndex(dir)
	ix.Build()
	s := &Server{ix: ix, pseudoCache: newPseudocodeCache(2)}

	// Verify line numbering & prompt rules
	numbered, sl, el, trunc := numberLinesForPrompt(src, 1, 0)
	if sl != 1 || el != 5 || trunc || !strings.Contains(numbered, "3 | func add") {
		t.Fatalf("unexpected numbered lines: sl=%d el=%d trunc=%v\n%s", sl, el, trunc, numbered)
	}
	prompt := buildPseudocodePrompt("math.go", "file", sl, el, numbered, false)
	if !strings.Contains(prompt, "ape-write-pseudocode") || !strings.Contains(prompt, "# L<start>-L<end>") {
		t.Fatalf("expected ape-write-pseudocode rules and line anchor instructions in prompt")
	}

	// Verify cache store + hit via HTTP handlers
	key := pseudocodeCacheKey("math.go", "file", sl, el, numbered)
	pseudoSample := "```python\ndef add(a, b):  # L3-L5\n    return sum(a, b)  # L4\n```"
	savePayload, _ := json.Marshal(map[string]string{"cacheKey": key, "pseudocode": pseudoSample})
	saveReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/api/understanding/pseudocode/cache", strings.NewReader(string(savePayload)))
	saveReq.RemoteAddr = "127.0.0.1:12345"
	saveReq.Header.Set("Origin", "http://127.0.0.1")
	saveRec := httptest.NewRecorder()
	s.handleUnderstandingPseudocodeCache(saveRec, saveReq)
	if saveRec.Code != http.StatusOK {
		t.Fatalf("expected 200 saving cache, got %d: %s", saveRec.Code, saveRec.Body.String())
	}

	getReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/api/understanding/pseudocode", strings.NewReader(`{"path":"math.go","mode":"file"}`))
	getReq.RemoteAddr = "127.0.0.1:12345"
	getReq.Header.Set("Origin", "http://127.0.0.1")
	getRec := httptest.NewRecorder()
	s.handleUnderstandingPseudocode(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on cached pseudocode, got %d: %s", getRec.Code, getRec.Body.String())
	}
	var out struct {
		Cached     bool   `json:"cached"`
		CacheKey   string `json:"cacheKey"`
		Pseudocode string `json:"pseudocode"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if !out.Cached || out.CacheKey != key || !strings.Contains(out.Pseudocode, "def add(a, b):") {
		t.Fatalf("unexpected cached response: %+v", out)
	}
}

func TestExtractFindingsFromReplyAndDismiss(t *testing.T) {
	replyJSON := "Analysis complete.\n```px0-findings\n" +
		`[{"severity":"blocker","path":"server.go","line":42,"title":"Missing nil check","body":"s.pr can be nil","suggestedFix":"Guard s.pr before dereferencing"}]` +
		"\n```"
	findings := extractFindingsFromReply("architecture", "Architecture & Quality", replyJSON)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding from JSON block, got %d", len(findings))
	}
	f := findings[0]
	if f.Severity != "blocker" || f.Path != "server.go" || f.Line != 42 || f.Title != "Missing nil check" || f.SuggestedFix == "" {
		t.Fatalf("unexpected parsed finding: %+v", f)
	}

	// Fallback markdown citation parser
	replyMd := "Findings:\n- **Critical** race condition in `agent.go:128` when writing map without lock.\n- Minor naming nit in `web/src/main.js:15`.\n"
	mdFindings := extractFindingsFromReply("performance", "Performance Impact", replyMd)
	if len(mdFindings) != 2 {
		t.Fatalf("expected 2 fallback findings, got %d", len(mdFindings))
	}
	if mdFindings[0].Severity != "blocker" || mdFindings[0].Path != "agent.go" || mdFindings[0].Line != 128 {
		t.Fatalf("unexpected first fallback finding: %+v", mdFindings[0])
	}
	if mdFindings[1].Severity != "nit" || mdFindings[1].Path != "web/src/main.js" || mdFindings[1].Line != 15 {
		t.Fatalf("unexpected second fallback finding: %+v", mdFindings[1])
	}

	// Dismiss endpoint
	dir := t.TempDir()
	ix := NewIndex(dir)
	ix.Build()
	s := &Server{ix: ix}
	s.reviewFlow = newReviewWorkflowManager(s)
	s.reviewFlow.run = &ReviewWorkflowRun{
		ID:       "wf-1",
		Status:   "completed",
		Findings: findings,
	}

	req := httptest.NewRequest(http.MethodPost, "/api/review-workflow/finding/dismiss", strings.NewReader(`{"id":"f-architecture-1","dismissed":true}`))
	req.Host = "127.0.0.1:7777"
	req.Header.Set("Origin", "http://127.0.0.1:7777")
	rec := httptest.NewRecorder()
	s.handleReviewFindingDismiss(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 dismissing finding, got %d: %s", rec.Code, rec.Body.String())
	}
	runAfter := s.reviewFlow.getRun()
	if !runAfter.Findings[0].Dismissed {
		t.Fatalf("expected finding to be dismissed")
	}
}
