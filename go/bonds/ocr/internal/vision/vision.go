package vision

import (
	"context"
	"encoding/base64"
	"net/http"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func Recognize(ctx context.Context, source aicompose.Source, settings ai.Chat, input ocr.Input, system, prompt string) (string, *ai.Usage, error) {
	if len(input.Data) == 0 || len(input.Data) > 20<<20 || settings.MaxTokens < 1 || settings.MaxTokens > 32000 ||
		len(system) > 64<<10 || len(prompt) > 64<<10 {
		return "", nil, ocr.ErrInput
	}
	mime := http.DetectContentType(input.Data)
	switch mime {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
	default:
		return "", nil, ocr.ErrInput
	}
	inputMIME := input.MIMEType
	if inputMIME == "image/jpg" {
		inputMIME = "image/jpeg"
	}
	if inputMIME != mime {
		return "", nil, ocr.ErrInput
	}
	provider, err := source.Resolve("")
	if err != nil {
		return "", nil, err
	}
	settings.Messages = []ai.Message{aicompose.Message(ai.System, system), {Role: ai.User, Blocks: []ai.Block{
		{Type: "image", MediaType: mime, Data: base64.StdEncoding.EncodeToString(input.Data)},
		{Type: "text", Text: prompt},
	}}}
	raw, usage, err := aicompose.Complete(ctx, provider, settings)
	return strings.TrimFunc(raw, validation.JavaScriptWhitespace), usage, err
}
