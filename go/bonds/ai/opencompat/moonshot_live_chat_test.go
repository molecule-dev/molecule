package opencompat_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestMoonshotLiveChatEvents(t *testing.T) {
	provider := newLiveMoonshot(t)
	chat := func(t *testing.T, request ai.Chat) []ai.Event {
		t.Helper()
		request.Model = "kimi-k3.1-pro"
		request.MaxTokens = 1200
		var events []ai.Event
		err := provider.Chat(t.Context(), request, func(event ai.Event) error {
			events = append(events, event)
			return nil
		})
		if err != nil {
			var response *httpclient.Error
			if errors.As(err, &response) {
				t.Fatalf("Moonshot chat returned HTTP %d", response.Status)
			}
			t.Fatalf("Moonshot chat failed (%T)", err)
		}
		if slices.ContainsFunc(events, func(event ai.Event) bool { return event.Type == "error" }) || len(events) == 0 {
			t.Fatal("Moonshot chat emitted an error or no events")
		}
		last := events[len(events)-1]
		if last.Type != "done" || last.Usage == nil || last.Usage.InputTokens < 1 || last.Usage.OutputTokens < 1 {
			t.Fatal("Moonshot chat did not finish with positive metering")
		}
		return events
	}
	t.Run("required_function_stream", func(t *testing.T) {
		const tool = "go_record_city"
		prompt := "Call the required function with the synthetic fixture city: Oslo."
		events := chat(t, ai.Chat{RequestID: "go-moonshot-required-function",
			Messages: []ai.Message{{Role: ai.User, Text: &prompt}},
			Thinking: &ai.Thinking{Effort: "low"},
			Tools: []ai.Tool{{Name: tool, Description: "Record the city name in a synthetic fixture.",
				Schema: json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}`)}},
			ToolChoice: &ai.ToolChoice{Mode: ai.ToolRequired},
		})
		start := slices.IndexFunc(events, func(event ai.Event) bool { return event.Type == "tool_use_start" })
		complete := slices.IndexFunc(events, func(event ai.Event) bool { return event.Type == "tool_use" })
		if start < 0 || complete <= start || events[start].Name != tool || events[complete].Name != tool ||
			events[start].ID == "" || events[complete].ID != events[start].ID {
			t.Fatal("Moonshot did not start the identified function before completing it")
		}
		var result struct{ City string }
		if json.Unmarshal(events[complete].Input, &result) != nil || !strings.EqualFold(result.City, "Oslo") {
			t.Fatal("Moonshot did not stream the synthetic function argument")
		}
	})
	t.Run("mixed_image_and_document", func(t *testing.T) {
		canvas := image.NewRGBA(image.Rect(0, 0, 96, 96))
		draw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.RGBA{G: 200, A: 255}), image.Point{}, draw.Src)
		var pixels bytes.Buffer
		if err := png.Encode(&pixels, canvas); err != nil {
			t.Fatal("could not encode the synthetic PNG")
		}
		// Chat completions represent the document as a text placeholder, and send the image inline.
		const document = "%PDF-1.4\n1 0 obj\n<</Type /Catalog>>\nendobj\n%%EOF\n"
		events := chat(t, ai.Chat{RequestID: "go-moonshot-image-and-document", Thinking: &ai.Thinking{Effort: "low"}, Messages: []ai.Message{{Role: ai.User, Blocks: []ai.Block{
			{Type: "text", Text: "Answer in English using one word. What color fills the attached PNG?"},
			{Type: "document", MediaType: "application/pdf", Filename: "go-fixture.pdf", Data: base64.StdEncoding.EncodeToString([]byte(document))},
			{Type: "image", MediaType: "image/png", Data: base64.StdEncoding.EncodeToString(pixels.Bytes())},
		}}}})
		var answer strings.Builder
		for _, event := range events {
			if event.Type == "text" {
				answer.WriteString(event.Content)
			}
		}
		if !strings.Contains(strings.ToLower(answer.String()), "green") {
			t.Fatal("Moonshot did not identify the synthetic image color")
		}
	})
	t.Run("native_reasoning_effort", func(t *testing.T) {
		events := chat(t, ai.Chat{RequestID: "go-moonshot-native-effort",
			Messages:  []ai.Message{{Role: ai.User, Text: new("Reply with one word: hello.")}},
			ExtraBody: map[string]json.RawMessage{"reasoning_effort": json.RawMessage(`"low"`)},
		})
		if !slices.ContainsFunc(events, func(event ai.Event) bool { return event.Type == "text" && event.Content != "" }) {
			t.Fatal("Moonshot did not return text with the native reasoning setting")
		}
	})
}
