package teleocr

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/ocr"
)

type scriptedTeleOCR struct {
	request ai.Chat
	output  int
	failure bool
}

func (*scriptedTeleOCR) Name() string { return "go-fixture" }

func (p *scriptedTeleOCR) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	p.request = call
	if p.failure {
		return emit(ai.Event{Type: "error", Message: "go-provider-private-detail", ErrorKey: "ai.error.timeout"})
	}
	if err := emit(ai.Event{Type: "text", Content: " go-transcribed "}); err != nil {
		return err
	}
	if err := emit(ai.Event{Type: "usage", Usage: &ai.Usage{OutputTokens: p.output}}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done", Usage: &ai.Usage{OutputTokens: 1}})
}

func TestTeleOCRVerbatimTextPromptAndTruncation(t *testing.T) {
	chat := &scriptedTeleOCR{output: 20}
	t.Setenv("TELEOCR_MODEL", "go-model")
	client := New(Config{AI: chat, MaxOutputTokens: 20})
	fixture := ocrtest.Picture(t)
	out, err := client.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
	var truncated *TruncatedError
	if !errors.As(err, &truncated) || truncated.PartialText != "go-transcribed" ||
		truncated.MaxTokens != 20 || len(out.Pages) != 0 || strings.Contains(err.Error(), "go-transcribed") {
		t.Fatal("terminal or preceding metering at the limit did not produce the typed truncation error")
	}
	call := chat.request
	if call.Model != "go-model" || call.MaxTokens != 20 || call.Temperature == nil || *call.Temperature != 0 ||
		len(call.Messages) != 2 || *call.Messages[0].Text != SystemPrompt ||
		len(call.Messages[1].Blocks) != 2 || call.Messages[1].Blocks[1].Text != TextPrompt {
		t.Fatal("self-hosted model did not receive the exact task prompt and sampling settings")
	}
	chat.output = 19
	out, err = client.Recognize(t.Context(), fixture, ocr.Options{})
	if err != nil || len(out.Pages) != 1 || out.Pages[0].Text != "go-transcribed" || out.Pages[0].Confidence != nil {
		t.Fatal("successful TeleOCR result lost its normalized page")
	}
}

func TestTeleOCRTableSpansAndFormulaFormatting(t *testing.T) {
	otsl := `<fcel>go & "text" <small><lcel><fcel>go-right<nl><ucel><xcel><ecel><nl>`
	want := `<table><tr><td rowspan="2" colspan="2">go &amp; &quot;text&quot; &lt;small&gt;</td><td>go-right</td></tr><tr><td></td></tr></table>`
	if TableHTML(otsl) != want || TableHTML(want) != want {
		t.Fatal("table helper changed normalized spans, ordering or escaping")
	}
	if TableHTML(`<table><tr><td onclick="go-test()">go-content</td></tr></table>`) != "" ||
		TableHTML(`<table><script>go-test()</script></table>`) != "" || TableHTML("go-invalid") != "" {
		t.Fatal("table helper passed unsafe tags or attributes")
	}
	if FormatFormula(`\[ x+y \]`) != "$$x+y$$" || FormatFormula("$a$") != "$a$" || FormatFormula(" b ") != "$$b$$" {
		t.Fatal("formula helper changed model delimiters")
	}
}

func TestTeleOCROpenCompatibleProtocol(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model       string
			Temperature *float64
			Messages    []struct {
				Role    string
				Content json.RawMessage
			}
		}
		if r.Method != http.MethodPost || r.URL.Path != "/v1/chat/completions" || json.NewDecoder(r.Body).Decode(&body) != nil ||
			body.Model != DefaultModel || body.Temperature == nil || *body.Temperature != 0 || len(body.Messages) != 2 {
			t.Error("model call did not follow the compatible chat wire contract")
			w.WriteHeader(400)
			return
		}
		var user []struct {
			Type     string
			Text     string
			ImageURL struct{ URL string } `json:"image_url"`
		}
		if json.Unmarshal(body.Messages[1].Content, &user) != nil || len(user) != 2 ||
			user[0].Type != "image_url" || !strings.HasPrefix(user[0].ImageURL.URL, "data:image/png;base64,") || user[1].Text != TextPrompt {
			t.Error("request lost the verbatim task or input image")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"go-text"},"finish_reason":"stop"}],
			"usage":{"prompt_tokens":12,"completion_tokens":2}}`))
	}))
	defer server.Close()
	chat, err := opencompat.New(opencompat.Config{Name: "go-teleocr-fixture", Endpoint: server.URL + "/v1/chat/completions",
		DefaultModel: DefaultModel, APIKey: "go-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := New(Config{AI: chat, Model: DefaultModel}).Recognize(t.Context(), ocrtest.Picture(t), ocr.Options{})
	if err != nil || out.Text != "go-text" || len(out.Pages) != 1 {
		t.Fatal("self-hosted compatible response did not yield an OCR page")
	}
}
