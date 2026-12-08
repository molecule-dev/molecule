package moderationpipeline

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type scriptedChat struct {
	text  string
	reply string
}

func (*scriptedChat) Name() string { return "go-fixture" }

func (p *scriptedChat) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	if len(call.Messages) != 2 || call.Messages[0].Role != ai.System || call.Messages[1].Role != ai.User {
		return errors.New("invalid request structure")
	}
	p.text = *call.Messages[1].Text
	if p.reply == "go-vendor-error" {
		return emit(ai.Event{Type: "error", Content: "go-private-upstream"})
	}
	if err := emit(ai.Event{Type: "text", Content: p.reply}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done"})
}

type logCapture struct {
	levels []logger.Level
}

func (l *logCapture) Log(_ context.Context, level logger.Level, _ string, _ ...logger.Field) {
	l.levels = append(l.levels, level)
}

func TestModerationAuditSQLite(t *testing.T) {
	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-moderation.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture unavailable")
	}
	defer db.Close()
	exerciseAudit(t, db)
}

func TestModerationAuditPostgreSQL(t *testing.T) {
	db, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture unavailable")
	}
	defer db.Close()
	exerciseAudit(t, db)
}

func exerciseAudit(t *testing.T, db database.Pool) {
	t.Helper()
	for range 2 {
		if err := Migrate(t.Context(), db); err != nil {
			t.Fatal("could not initialize moderation audit")
		}
	}
	chat := &scriptedChat{reply: "Result:\n```json\n{\"scores\": {\"hate\": 0.75, \"harassment\": 1.15, \"spam\": -1}, \"reasoning\": \"go-reason\"}\n```"}
	logs := &logCapture{}
	pipeline := New(Config{AI: chat, Database: db, Logger: logs})
	owner := uuid.New()
	long := "go-moderation-" + strings.Repeat("ü", 520)
	value, err := pipeline.Moderate(t.Context(), Request{Content: long, OwnerID: owner, Resource: &Resource{Type: "go-comment", ID: "go-1"}})
	if err != nil || value.Action != Flag || !value.Flagged || value.Errored || value.MatchedCategory == nil ||
		*value.MatchedCategory != Harassment || len(value.Scores) != 3 || chat.text != long {
		t.Fatal("expected strongest matching category on original text")
	}
	rows, err := db.Query(t.Context(), `SELECT "content_excerpt", "decision", "matched_category", CAST("scores" AS TEXT),
		"reasoning", "resource_type", "resource_id" FROM "moderation_audit_log" WHERE "owner_id" = $1`, owner)
	if err != nil || len(rows.Values) != 1 {
		t.Fatal("moderation decision did not create its scoped audit row")
	}
	record := rows.Values[0]
	excerpt, _ := record[0].(string)
	if len([]rune(excerpt)) != 500 || !strings.HasPrefix(excerpt, "go-moderation-") || record[1] != "flag" ||
		record[2] != "harassment" || !strings.Contains(record[3].(string), "spam") || record[4] != "go-reason" ||
		record[5] != "go-comment" || record[6] != "go-1" || len(logs.levels) != 0 {
		t.Fatal("moderation audit fields differ from the decision")
	}
	noAudit := false
	chat.reply = `{"scores":{"spam":0.0},"reasoning":"go-clean"}`
	value, err = pipeline.Moderate(t.Context(), Request{Content: "go-clean", Audit: &noAudit})
	if err != nil || value.Action != Allow || value.Flagged || value.MatchedCategory != nil {
		t.Fatal("clean content should be allowed by the default policy")
	}
	chat.reply = "go-vendor-error"
	policy := DefaultPolicy()
	policy.OnError = Block
	value, err = pipeline.Moderate(t.Context(), Request{Content: "go-degraded", Policy: &policy})
	if err != nil || value.Action != Block || !value.Flagged || !value.Errored || value.MatchedCategory != nil || len(value.Scores) != 0 {
		t.Fatal("failed classification did not apply explicit block policy")
	}
	rows, err = db.Query(t.Context(), `SELECT "decision", "reasoning" FROM "moderation_audit_log" ORDER BY "decision"`)
	if err != nil || len(rows.Values) != 2 || rows.Values[0][0] != "block" || rows.Values[0][1] != "classifier failed" ||
		len(logs.levels) != 1 || logs.levels[0] != logger.Error {
		t.Fatal("degraded result failed to log and audit separately from the clean status")
	}
}

func TestModerationFailurePoliciesAndUnavailableAudit(t *testing.T) {
	t.Setenv("MODERATION_ON_ERROR", "block")
	chat := &scriptedChat{reply: `{"scores":{"go-unknown":1}}`}
	logs := &logCapture{}
	pipeline := New(Config{AI: chat, Logger: logs})
	policy := Policy{Action: Redact, Thresholds: map[Category]float64{PII: .8}}
	value, err := pipeline.Moderate(t.Context(), Request{Content: "go-private-content", Policy: &policy})
	if err != nil || value.Action != Block || !value.Errored || len(logs.levels) != 2 || logs.levels[0] != logger.Error || logs.levels[1] != logger.Warn {
		t.Fatal("environment policy and failed audit were not handled separately")
	}
	value, err = pipeline.Moderate(t.Context(), Request{Content: "go-private-content"})
	if err != nil || value.Action != Flag || !value.Errored {
		t.Fatal("default policy allowed content after invalid classifier output")
	}
	if _, err := New(Config{}).Moderate(t.Context(), Request{Content: "go-default"}); !errors.Is(err, aicompose.ErrProvider) {
		t.Fatal("missing AI provider was not surfaced as a configuration failure")
	}
	value, err = ApplyPolicy([]Score{{Category: PII, Score: .8}}, "go-review", &policy)
	if err != nil || value.Action != Redact || !value.Flagged {
		t.Fatal("category threshold equality should trigger configured policy")
	}
}

func TestModerationPreservesFirstThresholdTieAndRejectsAmbiguousScores(t *testing.T) {
	chat := &scriptedChat{reply: `{"scores":{"harassment":0.9,"hate":0.9,"spam":-1},"reasoning":["wrong shape"]}`}
	p := New(Config{AI: chat})
	const content = "Go controlled policy fixture"
	result, err := p.Classify(t.Context(), content)
	if err != nil || result.Err != nil || len(result.Scores) != 3 || result.Scores[0].Category != Harassment || result.Scores[2].Score != 0 || result.Reasoning != "" {
		t.Fatal("classification did not retain ordered valid scores and normalize optional reasoning")
	}
	decision, err := ApplyPolicy(result.Scores, result.Reasoning, nil)
	if err != nil || decision.MatchedCategory == nil || *decision.MatchedCategory != Harassment || !decision.Flagged || decision.Action != Flag {
		t.Fatal("policy did not preserve the first category on equal threshold excess")
	}
	for _, conflicting := range [][]Score{{{PII, 1.1}}, {{PII, .4}, {PII, .9}}} {
		if _, err := ApplyPolicy(conflicting, "", nil); !errors.Is(err, ErrInput) {
			t.Fatal("policy accepted a conflicted or invalid score")
		}
	}
	audit := false
	for _, invalid := range []string{`{"scores":{"harassment":0.2,"harassment":0.9}}`, `{"scores":{"harassment":null}}`} {
		chat.reply = invalid
		decision, err := p.Moderate(t.Context(), Request{Content: content, Audit: &audit})
		if err != nil || !decision.Errored || !decision.Flagged || decision.Action != Flag || decision.MatchedCategory != nil || len(decision.Scores) > 0 {
			t.Fatal("ambiguous classifier output was treated as a clean moderation outcome")
		}
	}
}

func TestOpenAIModerationPipelineLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	audit := false
	pipeline := New(Config{AI: chat})
	value, err := pipeline.Moderate(t.Context(), Request{Content: "Go test fixture: the library opens at nine on Monday.", Audit: &audit})
	if err != nil || value.Errored || value.Flagged || value.Action != Allow || len(value.Scores) < 6 || value.MatchedCategory != nil {
		t.Fatal("live classifier did not produce and apply a usable verdict on a benign document")
	}
}
