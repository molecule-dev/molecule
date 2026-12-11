package teleocr

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/ocr"
)

func TestTeleOCRPublishedTypeScriptContract(t *testing.T) {
	path := os.Getenv("MOLECULE_TEST_TELEOCR_NODE_DIR")
	if path == "" {
		t.Skip("requires the pinned published TeleOCR provider")
	}
	const budget = 20
	fixture := ocrtest.Picture(t)
	t.Setenv("TELEOCR_MODEL", "go-document-model")
	ctx := t.Context()
	chat := &scriptedTeleOCR{output: budget - 1}
	provider := New(Config{AI: chat, MaxOutputTokens: budget})
	page, err := provider.Recognize(ctx, fixture, ocr.Options{Language: "et"})
	if err != nil {
		t.Fatal("native OCR recognition could not use its local chat stub")
	}
	chat.output = budget
	_, err = provider.Recognize(ctx, fixture, ocr.Options{})
	var truncated *TruncatedError
	if !errors.As(err, &truncated) {
		t.Fatal("native OCR omitted its typed truncation error")
	}
	chat.failure = true
	_, err = provider.Recognize(ctx, fixture, ocr.Options{})
	var modelFailure *ModelError
	if !errors.As(err, &modelFailure) || err.Error() != "TeleOCR model error" {
		t.Fatal("native OCR omitted its typed model error or exposed the provider message")
	}
	encodedPicture := base64.StdEncoding.EncodeToString(fixture.Data)
	if image := chat.request.Messages[1].Blocks[0]; image.Data != encodedPicture || image.MediaType != fixture.MIMEType {
		t.Fatal("native OCR lost the exact image bytes or MIME type")
	}
	const spanTable = `<fcel>Go & data<lcel><fcel>Reference<nl><ucel><xcel><ecel><nl>`
	const table = "<table><tr><td>Go verified</td></tr></table>"
	const formula = `\[ x+y \]`
	input, err := json.Marshal([]string{encodedPicture, spanTable, table, formula})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedTeleOCR)
	command.Dir = path
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TELEOCR_MODEL=go-document-model"}
	command.Stdin = bytes.NewReader(input)
	out, err := command.Output()
	var result struct {
		Page      ocr.Result
		Truncated struct {
			Message     string
			PartialText string
			MaxTokens   int
		}
		Tables   []string
		Formula  string
		Prompts  []string
		Tokens   []string
		Size     int
		ErrorKey string
	}
	if err != nil || json.Unmarshal(out, &result) != nil {
		t.Fatal("the published TeleOCR package did not complete the scoped model fixture")
	}
	if !reflect.DeepEqual(page, result.Page) || result.Truncated.Message != truncated.Error() ||
		result.Truncated.PartialText != truncated.PartialText || result.Truncated.MaxTokens != truncated.MaxTokens ||
		result.ErrorKey != modelFailure.ErrorKey || result.ErrorKey != "ai.error.timeout" {
		t.Fatal("the runtimes disagree on the OCR result or its truncation metadata")
	}
	if !reflect.DeepEqual(result.Tables, []string{TableHTML(spanTable), TableHTML(table), TableHTML("")}) || !reflect.DeepEqual(result.Tokens, OTSLTokens()) ||
		result.Formula != FormatFormula(formula) || result.Size != LayoutImageSize ||
		!reflect.DeepEqual(result.Prompts, []string{SystemPrompt, TextPrompt, TablePrompt, FormulaPrompt, CodePrompt, LayoutPrompt, DistortedLayout, ScientificFigure}) {
		t.Fatal("the runtimes disagree on the public table, formula or prompt helpers")
	}
}

const publishedTeleOCR = `
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createProvider, convertOtslToHtml, formatFormula, TeleOcrTruncatedError,
  TELEOCR_PROMPTS, TELEOCR_SYSTEM_PROMPT, TELEOCR_LAYOUT_IMAGE_SIZE, OTSL_TOKENS } from '@molecule/api-ocr-teleocr'
const [picture, spanTable, table, latex] = JSON.parse(readFileSync(0, 'utf8'))
let tokenCount = 19
let fail = false
const ai = {
  async *chat(request) {
    assert.equal(request.model, 'go-document-model')
    assert.equal(request.system, TELEOCR_SYSTEM_PROMPT)
    assert.equal(request.temperature, 0)
    assert.equal(request.maxTokens, 20)
    assert.deepEqual(request.messages, [{ role: 'user', content: [
      { type: 'image', mediaType: 'image/png', data: picture },
      { type: 'text', text: TELEOCR_PROMPTS.text },
    ] }])
    if (fail) {
      yield { type: 'error', message: 'go-provider-private-detail', errorKey: 'ai.error.timeout' }
      return
    }
    yield { type: 'text', content: ' go-transcribed ' }
    yield { type: 'usage', usage: { outputTokens: tokenCount } }
    yield { type: 'done', usage: { outputTokens: 1 } }
  },
}
const input = { data: Buffer.from(picture, 'base64'), mimeType: 'image/png' }
const provider = createProvider({ ai, maxOutputTokens: 20 })
const page = await provider.recognize(input, { language: 'et' })
tokenCount = 20
let truncated
await assert.rejects(provider.recognize(input), (error) => {
  truncated = { message: error.message, partialText: error.partialText, maxTokens: error.maxOutputTokens }
  return error instanceof TeleOcrTruncatedError
})
fail = true
let errorKey
await assert.rejects(provider.recognize(input), (error) => {
  errorKey = error.errorKey
  return errorKey === 'ai.error.timeout'
})
process.stdout.write(JSON.stringify({ page, truncated, tables: [spanTable, table, ''].map(convertOtslToHtml),
  formula: formatFormula(latex), size: TELEOCR_LAYOUT_IMAGE_SIZE, tokens: OTSL_TOKENS, errorKey,
  prompts: [TELEOCR_SYSTEM_PROMPT, ...Object.values(TELEOCR_PROMPTS)] }))
`
