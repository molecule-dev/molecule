package app

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/aiconversation"
)

type conversationTestAI func(context.Context, ai.Chat, ai.Emit) error

func (conversationTestAI) Name() string { return "go-conversation-test" }
func (p conversationTestAI) Chat(ctx context.Context, request ai.Chat, emit ai.Emit) error {
	return p(ctx, request, emit)
}

func TestSQLiteConversationHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-conversation.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite conversations database")
	}
	conversationHTTP(t, pool)
}

func TestPostgreSQLConversationHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL conversations database")
	}
	conversationHTTP(t, pool)
}

func TestSQLiteConversationUnconfigured(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-conversation-unconfigured.sqlite"))
	if err != nil {
		t.Fatal("could not open conversation fixture")
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceProject, ResourceAIConversation}})
	owner, _ := f.signup("go-conversation-disabled")
	path := "/api/projects/" + conversationProject(f, owner) + "/chat"
	result := f.call(200, "POST", path, owner, `{"message":"go-offline-message"}`).Body.String()
	if !strings.Contains(result, `"errorKey":"conversation.error.aiNotConfigured"`) || !strings.Contains(result, `"type":"done"`) {
		t.Fatal("the missing provider did not return a terminal SSE error")
	}
	if messages := conversationMessages(f, path, owner); len(messages) != 1 || messages[0].Content != "go-offline-message" {
		t.Fatal("configured absence did not retain the user's own message")
	}
}

func TestOpenAIConversationLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	provider, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		APIKey: os.Getenv("OPENAI_API_KEY"), DefaultModel: "gpt-4.1-mini", IncludeUsage: true, Timeout: time.Minute})
	if err != nil {
		t.Fatal("could not configure the live conversation provider")
	}
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL for the live conversation test")
	}
	f := newResourceFixture(t, Config{Database: pool, ChatProvider: provider, Resources: []Resource{ResourceUser, ResourceProject, ResourceAIConversation}})
	owner, _ := f.signup("go-live-conversation")
	path := "/api/projects/" + conversationProject(f, owner) + "/chat"
	result := f.call(200, "POST", path, owner, `{"message":"Reply with only go-check. This is a synthetic SSE transport test."}`).Body.String()
	if !strings.Contains(result, `"type":"done"`) || !strings.Contains(result, `"usage":`) || strings.Contains(result, `"type":"error"`) {
		t.Fatal("live stream did not produce a successful terminal metering event")
	}
	history := conversationMessages(f, path, owner)
	if len(history) != 2 || history[1].Role != ai.Assistant || !strings.Contains(strings.ToLower(history[1].Content), "go-check") {
		t.Fatal("live streaming reply did not persist in the PostgreSQL history")
	}
}

func conversationProject(f resourceFixture, token string) string {
	f.t.Helper()
	var value struct{ ID string }
	if json.Unmarshal(f.call(201, "POST", "/api/projects", token, `{"name":"go-conversation","projectType":"api"}`).Body.Bytes(), &value) != nil || value.ID == "" {
		f.t.Fatal("could not prepare conversation project")
	}
	return value.ID
}

func conversationMessages(f resourceFixture, path, token string) []aiconversation.Message {
	f.t.Helper()
	var value struct{ Messages []aiconversation.Message }
	if json.Unmarshal(f.call(200, "GET", path, token, "").Body.Bytes(), &value) != nil || value.Messages == nil {
		f.t.Fatal("conversation history shape invalid")
	}
	return value.Messages
}

func conversationHTTP(t *testing.T, pool database.Pool) {
	var calls atomic.Int32
	seen := make(chan ai.Chat, 3)
	requestStarted, continueReply := make(chan struct{}), make(chan struct{})
	provider := conversationTestAI(func(ctx context.Context, request ai.Chat, emit ai.Emit) error {
		calls.Add(1)
		seen <- request
		if last := request.Messages[len(request.Messages)-1]; last.Text != nil && *last.Text == "go-clear-before-reply" {
			close(requestStarted)
			select {
			case <-continueReply:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		for _, event := range []ai.Event{{Type: "text", Content: "go-"}, {Type: "text", Content: "answer"},
			{Type: "tool_use", ID: "go-tool", Name: "go_lookup", Input: json.RawMessage(`{"query":"go-lookup"}`)},
			{Type: "usage", Usage: &ai.Usage{InputTokens: 8, OutputTokens: 2}}, {Type: "done"}} {
			if err := emit(event); err != nil {
				return err
			}
		}
		return nil
	})
	f := newResourceFixture(t, Config{Database: pool, ChatProviders: map[string]ai.Provider{provider.Name(): provider}, ConversationModels: []string{"go-model"},
		Resources: []Resource{ResourceUser, ResourceProject, ResourceAIConversation}})
	owner, ownerID := f.signup("go-conversation-owner")
	outsider, _ := f.signup("go-conversation-outsider")
	project := conversationProject(f, owner)
	path := "/api/projects/" + project + "/chat"
	if active, ok := bond.Get[ai.Provider](f.runtime.Registry(), ai.Category); !ok || active.Name() != provider.Name() {
		t.Fatal("configured chat provider was not bonded")
	}
	f.call(401, "GET", path, "", "")
	f.call(403, "GET", path, outsider, "")
	f.call(403, "POST", path, outsider, `{"message":"go-unauthorized","userId":"`+ownerID+`"}`)
	f.call(403, "DELETE", path, outsider, "")
	f.call(403, "GET", "/api/projects/"+uuid.New()+"/chat", owner, "")
	f.call(400, "POST", path, owner, `{}`)
	f.call(400, "POST", path, owner, `{"message":"go-invalid","model":"go-unapproved"}`)
	f.call(400, "POST", path, owner, `{"message":"go-invalid","attachments":[{"mediaType":"application/pdf","data":"%%%"}]}`)
	if calls.Load() != 0 || len(conversationMessages(f, path, owner)) != 0 {
		t.Fatal("denied or malformed requests reached upstream chat or private history")
	}
	first := f.call(200, "POST", path, owner, `{"message":"go-first","model":"go-model","attachments":[{"mediaType":"image/png","data":"Z28=","filename":"go-test.png"}]}`)
	if first.Header().Get("Content-Type") != "text/event-stream" || !first.Flushed || !strings.Contains(first.Body.String(), `"type":"conversation"`) ||
		!strings.Contains(first.Body.String(), `"type":"tool_use"`) || !strings.Contains(first.Body.String(), `"outputTokens":2`) || strings.Count(first.Body.String(), `"type":"done"`) != 1 {
		t.Fatal("stream did not emit live SSE frames and one terminal metering event")
	}
	if request := <-seen; request.Model != "go-model" || len(request.Messages) != 1 || len(request.Messages[0].Blocks) != 2 || request.Messages[0].Blocks[1].Data != "Z28=" {
		t.Fatal("typed image and model were not forwarded through the configured provider")
	}
	history := conversationMessages(f, path, owner)
	if len(history) != 2 || history[0].Role != ai.User || history[1].Content != "go-answer" || len(history[1].ToolCalls) != 1 ||
		len(history[0].Attachments) != 1 || history[0].Attachments[0].Size != 2 || strings.Contains(f.call(200, "GET", path, owner, "").Body.String(), "Z28=") {
		t.Fatal("history failed to persist each turn and omit attachment bytes")
	}
	service, ok := bond.Get[*aiconversation.Service](f.runtime.Registry(), aiconversation.Category)
	if !ok {
		t.Fatal("project conversation service was not registered")
	}
	value, err := service.UpdateContext(t.Context(), ownerID, project, &aiconversation.Context{System: "go-system", Model: "go-unapproved"})
	if err != nil || value.Context.System != "go-system" {
		t.Fatal("could not update an owned conversation's context")
	}
	f.call(204, "DELETE", path+"?conversationId="+uuid.New(), owner, "")
	if len(conversationMessages(f, path, owner)) != 2 {
		t.Fatal("scoped deletion removed a different conversation")
	}
	server := httptest.NewServer(f.runtime)
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", server.URL+path, strings.NewReader(`{"message":"go-clear-before-reply"}`))
	if err != nil {
		t.Fatal("could not prepare browser-independent streaming test")
	}
	req.Header.Set("Authorization", "Bearer "+owner)
	req.Header.Set("Content-Type", "application/json")
	response, err := server.Client().Do(req)
	if err != nil {
		t.Fatal("conversation greeting was buffered behind the pending provider")
	}
	defer response.Body.Close()
	stream := bufio.NewReader(response.Body)
	if line, err := stream.ReadString('\n'); err != nil || !strings.Contains(line, `"type":"conversation"`) {
		t.Fatal("the HTTP client did not receive an incremental greeting frame")
	}
	select {
	case <-requestStarted:
	case <-ctx.Done():
		t.Fatal("test provider did not receive its follow-up message")
	}
	if request := <-seen; len(request.Messages) != 4 || request.Messages[0].Text == nil || *request.Messages[0].Text != "go-system" || request.Model != "" {
		t.Fatal("the provider did not receive the stored turns and system context with its default model")
	}
	f.call(204, "DELETE", path, owner, "")
	close(continueReply)
	if output, err := io.ReadAll(stream); err != nil || !strings.Contains(string(output), `"type":"done"`) {
		t.Fatal("the pending stream did not finish after clearing history")
	}
	if len(conversationMessages(f, path, owner)) != 0 {
		t.Fatal("a concurrent completion resurrected deleted chat history")
	}
	store := pool.(database.Stores).DataStore()
	for i := range 2 {
		_, err := store.Create(t.Context(), "conversations", database.Record{"id": uuid.New(), "projectId": project,
			"messages": fmt.Sprintf(`[{"role":"user","content":"go-legacy-%d"}]`, i), "aiContext": `{}`})
		if err != nil {
			t.Fatal("could not prepare legacy conversation fixture")
		}
	}
	f.call(400, "DELETE", path, owner, "")
	if value, err := service.Read(t.Context(), ownerID, project); err != nil || value.ID == "" {
		t.Fatal("an ambiguous legacy clear changed stored conversations")
	} else {
		f.call(204, "DELETE", path+"?conversationId="+value.ID, owner, "")
	}
	f.call(204, "DELETE", path, owner, "")
	legacyID := uuid.New()
	if _, err := store.Create(t.Context(), "conversations", database.Record{"id": legacyID, "projectId": project,
		"messages": `"go-legacy-invalid-json"`, "aiContext": `[]`}); err != nil {
		t.Fatal("could not create a conversation with legacy JSON fields")
	}
	if messages := conversationMessages(f, path, owner); len(messages) != 0 {
		t.Fatal("legacy history should return an empty message list")
	}
	legacy, err := service.Read(t.Context(), ownerID, project)
	if err != nil || legacy.ID != legacyID || legacy.Context.System != "" || legacy.Context.ToolState != nil || legacy.Context.Model != "" {
		t.Fatal("legacy context should return a readable empty state")
	}
	f.call(403, "GET", path, outsider, "")
	if _, err := service.UpdateContext(t.Context(), ownerID, project, &aiconversation.Context{Model: "go-model"}); err != nil {
		t.Fatal("could not set an approved conversation model")
	}
	f.call(200, "POST", path, owner, `{"message":"go-legacy-recovery"}`)
	if request := <-seen; request.Model != "go-model" || len(request.Messages) != 1 {
		t.Fatal("the provider did not receive the approved stored model and repaired history")
	}
	f.call(204, "DELETE", path, owner, "")
}
