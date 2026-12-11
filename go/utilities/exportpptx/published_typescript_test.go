package exportpptx

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestPublishedPowerPointHandlerContract(t *testing.T) {
	modules := os.Getenv("MOLECULE_TEST_PPTX_NODE_DIR")
	if modules == "" {
		t.Skip("requires the pinned published PowerPoint exporter")
	}
	const filename = "Revenue 2026 P3.pptx"
	request, err := json.Marshal(map[string]any{"deck": sampleDeck(t), "options": map[string]string{"filename": "Revenue/2026:P3"}})
	if err != nil {
		t.Fatal(err)
	}
	requests := []json.RawMessage{
		request,
		json.RawMessage(`[]`),
		json.RawMessage(`{"deck":{},"options":{"filename":1}}`),
		json.RawMessage(`{"slides":[{"elements":[{"kind":"text","x":1,"y":1,"w":2,"h":2,"body":"go-slides","bold":null}]}]}`),
		json.RawMessage(`{"slides":[{"elements":[{"kind":"chart","x":1,"y":1,"w":2,"h":2,"chart":"scatter","series":[]}]}]}`),
		json.RawMessage(`{"slides":[{"elements":[{"kind":"image","src":"go-unapproved","x":1,"y":1,"w":2,"h":2}]}]}`),
		json.RawMessage(`{"title":"blocked","slides":[]}`),
		json.RawMessage(`{"deck":{"slides":[{"elements":[
			{"kind":"text","x":1,"y":1,"w":2,"h":3,"body":"go-default-style"},
			{"kind":"shape","x":1,"y":2,"w":2,"h":3,"shape":"roundedRect","rectRadius":0.25,"lineWidth":0}
		]}]},"options":{"filename":"Revenue/2026:P3"}}`),
	}
	input, err := json.Marshal(requests)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "-e", publishedPPTX)
	command.Dir = modules
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	out, err := command.Output()
	var reference []struct {
		Status  int
		Error   string
		Type    string
		Name    string
		Length  int64
		Content []byte
	}
	if err != nil || json.Unmarshal(out, &reference) != nil || len(requests) != len(reference) {
		t.Fatal("the published PowerPoint handler did not complete the fixture")
	}
	local := Handler(HandlerOptions{Validate: func(_ context.Context, deck Deck, _ Options) error {
		if deck.Title == "blocked" {
			return errors.New("go-quota")
		}
		return nil
	}})
	for i, input := range requests {
		expected := reference[i]
		response := httptest.NewRecorder()
		local.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/export/pptx", bytes.NewReader(input)))
		if response.Code != expected.Status {
			t.Fatalf("fixture %d returned %d in Go and %d in TypeScript", i, response.Code, expected.Status)
		}
		if expected.Status != http.StatusOK {
			var output struct{ Error string }
			if json.Unmarshal(response.Body.Bytes(), &output) != nil || output.Error != expected.Error {
				t.Fatalf("fixture %d error changed: Go %q, TypeScript %q", i, output.Error, expected.Error)
			}
			continue
		}
		for _, header := range []string{response.Header().Get("Content-Disposition"), expected.Name} {
			kind, options, err := mime.ParseMediaType(header)
			if err != nil || kind != "attachment" || options["filename"] != filename {
				t.Fatal("the filename wire contract changed")
			}
		}
		if expected.Type != ContentType || response.Header().Get("Content-Type") != ContentType || expected.Length != int64(len(expected.Content)) {
			t.Fatal("both handlers must return a complete downloadable PowerPoint document")
		}
		for _, rendered := range [][]byte{response.Body.Bytes(), expected.Content} {
			parts := unzip(t, rendered)
			if i == len(requests)-1 {
				slide := string(parts["ppt/slides/slide1.xml"])
				theme := string(parts["ppt/theme/theme1.xml"])
				if !strings.Contains(slide, `anchor="ctr"`) || strings.Contains(slide, `<a:latin typeface=`) ||
					!strings.Contains(theme, `<a:minorFont><a:latin typeface="Calibri"`) ||
					!strings.Contains(slide, `prst="roundRect"`) || !strings.Contains(slide, `name="adj" fmla="val 12500"`) ||
					!strings.Contains(slide, `<a:ln w="12700"><a:solidFill><a:srgbClr val="000000"`) {
					t.Fatal("the editable drawing changed its inherited font, text positioning, radius, or explicit zero-width border")
				}
				continue
			}
			for name, fragment := range map[string]string{
				"ppt/slides/slide1.xml":           "Revenue &amp; costs",
				"ppt/notesSlides/notesSlide1.xml": "Question period",
				"ppt/charts/chart1.xml":           "<c:barChart>",
				"ppt/charts/chart2.xml":           "<c:lineChart>",
				"ppt/charts/chart3.xml":           "<c:pieChart>",
			} {
				if !strings.Contains(string(parts[name]), fragment) {
					t.Errorf("PowerPoint part %s did not preserve %q", name, fragment)
				}
			}
		}
	}
}

const publishedPPTX = `
import { readFileSync } from 'node:fs'
import { createPptxExportHandler } from '@molecule/api-export-pptx'
const handle = createPptxExportHandler({ validate(deck) {
  if (deck.title === 'blocked') throw new Error('go-quota')
} })
const results = []
for (const body of JSON.parse(readFileSync(0, 'utf8'))) {
  const headers = {}
  const response = {}
  await handle({ body }, {
    setHeader: (name, value) => { headers[name] = value },
    setStatus: (status) => { response.status = status },
    sendJson: (body) => { response.error = body.error },
    sendBuffer: (buffer) => { response.content = buffer.toString('base64') },
  })
  if (response.content) Object.assign(response, {
    type: headers['Content-Type'], name: headers['Content-Disposition'], length: Number(headers['Content-Length']),
  })
  results.push(response)
}
process.stdout.write(JSON.stringify(results))
`
