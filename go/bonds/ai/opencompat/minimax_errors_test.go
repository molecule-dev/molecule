package opencompat_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestMiniMaxBadRequestIsTerminalAndSafe(t *testing.T) {
	const diagnosticFixture = "go-private-vendor-diagnostic"
	for _, example := range []struct{ name, diagnostic, message string }{
		{"context", "context length exceeded", "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."},
		{"parameter", "temperature must be <= 2", "AI request was invalid — check the model and request parameters."},
	} {
		t.Run(example.name, func(t *testing.T) {
			var requests atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/v1/chat/completions" {
					t.Error("unexpected MiniMax request route")
				}
				requests.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":{"message":`+strconv.Quote(diagnosticFixture+" "+example.diagnostic)+`}}`)
			}))
			t.Cleanup(upstream.Close)
			provider, err := opencompat.New(opencompat.Config{Name: "minimax", APIKey: "go-test-only", DefaultModel: "minimax-m4",
				Endpoint: upstream.URL + "/v1/chat/completions", Retry: opencompat.RetryPolicy{MaxRetries: 2}})
			if err != nil {
				t.Fatal(err)
			}
			want := []ai.Event{{Type: "error", ErrorKey: "ai.error.apiError", Message: example.message}}
			for _, nonStreaming := range []bool{false, true} {
				var actual []ai.Event
				var rejections int
				chat := ai.Chat{NonStreaming: nonStreaming, Messages: []ai.Message{{Role: ai.User, Text: new("Go fixture")}},
					OnProviderHTTPError: func(status int, detail string) {
						rejections++
						if status != http.StatusBadRequest || strings.Contains(detail, diagnosticFixture) {
							t.Error("MiniMax did not report a safe HTTP rejection")
						}
					}}
				if err := provider.Chat(t.Context(), chat, func(event ai.Event) error { actual = append(actual, event); return nil }); err != nil || !reflect.DeepEqual(actual, want) || rejections != 1 {
					t.Fatalf("MiniMax did not emit a single safe error (nonStreaming=%t, err=%v)", nonStreaming, err)
				}
			}
			if requests.Load() != 2 {
				t.Fatal("MiniMax retried a request rejected with HTTP 400")
			}
			t.Run("published", func(t *testing.T) {
				fixture := os.Getenv("MOLECULE_TEST_HOSTED_TOOL_RESPONSES_NODE_DIR")
				if fixture == "" {
					t.Skip("requires the pinned published MiniMax provider")
				}
				command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMiniMaxBadRequest, upstream.URL)
				command.Dir = fixture
				command.Env = []string{"PATH=" + os.Getenv("PATH")}
				output, err := command.Output()
				var reference [][]ai.Event
				if err != nil || json.Unmarshal(output, &reference) != nil || len(reference) != 2 ||
					!reflect.DeepEqual(reference[0], want) || !reflect.DeepEqual(reference[1], want) || requests.Load() != 4 {
					t.Fatal("the Go error events differed from the published MiniMax provider")
				}
			})
		})
	}
}

const publishedMiniMaxBadRequest = `
import {createProvider} from '@molecule/api-ai-minimax';
const provider=createProvider({apiKey:'go-test-only',baseUrl:process.argv[1]});
const cases=[];
for (const stream of [true,false]) {
  const events=[];
  for await (const event of provider.chat({stream,messages:[{role:'user',content:'Go fixture'}]})) events.push(event);
  cases.push(events);
}
process.stdout.write(JSON.stringify(cases));
`
