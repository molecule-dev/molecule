package readability

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/webcontent"
)

func TestPublishedReadabilityExtractsSameStandaloneContent(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_READABILITY_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published TypeScript Readability package")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute path for the Readability reference")
	}
	type example struct {
		Name            string            `json:"name"`
		HTML            string            `json:"html"`
		BaseURL         string            `json:"baseUrl,omitempty"`
		Format          webcontent.Format `json:"format,omitempty"`
		IncludeLinks    bool              `json:"includeLinks,omitempty"`
		MaxContentChars *int              `json:"maxContentChars,omitempty"`
	}
	capacity := 7
	var links strings.Builder
	links.WriteString(`<nav>`)
	for index := range webcontent.MaxLinks + 20 {
		_, _ = fmt.Fprintf(&links, `<a href="/go-link-%d">Go link %d</a> `, index, index)
		_, _ = fmt.Fprintf(&links, `<a href="/go-link-%d">Repeated</a> `, index)
	}
	links.WriteString(`</nav>`)
	examples := []example{
		{Name: "article markdown and links", HTML: articleHTML(), BaseURL: "https://docs.example.test/go-original", IncludeLinks: true},
		{Name: "article text", HTML: articleHTML(), BaseURL: "https://docs.example.test/go-original", Format: webcontent.Text},
		{Name: "bound text without an origin", HTML: `<p>Go note with an <a href="./go-relative">unresolved link</a> and <a href="https://example.test/go-related">a public link</a>.</p>`, Format: webcontent.Text, IncludeLinks: true, MaxContentChars: &capacity},
		{Name: "noscript fallback content", HTML: `<html><head><title>Go app</title></head><body><div id="root"></div><noscript><p>Go <strong>requires</strong> scripts.</p></noscript></body></html>`, BaseURL: "https://app.example.test/", Format: webcontent.Text},
		{Name: "article fenced code", HTML: strings.Replace(articleHTML(), "<table>", "<pre><code class=\"language-go\">fmt.Println(\"go fixture\")\n</code></pre><table>", 1), BaseURL: "https://docs.example.test/"},
		{Name: "deduped link cap", HTML: links.String(), BaseURL: "https://docs.example.test/", Format: webcontent.Text, IncludeLinks: true, MaxContentChars: &capacity},
	}
	input, err := json.Marshal(examples)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedReadability)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	stdout, err := command.Output()
	var reference []map[string]any
	if err != nil || json.Unmarshal(stdout, &reference) != nil || len(reference) != len(examples) {
		t.Fatal("the published Readability extractor did not return the fixture results")
	}
	for i, sample := range examples {
		t.Run(sample.Name, func(t *testing.T) {
			out, err := ExtractReadable(t.Context(), sample.HTML, ExtractOptions{BaseURL: sample.BaseURL, Format: sample.Format,
				IncludeLinks: sample.IncludeLinks, MaxContentChars: sample.MaxContentChars})
			if err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(out)
			var native map[string]any
			if err != nil || json.Unmarshal(data, &native) != nil {
				t.Fatal("the Go Readability result was not valid JSON")
			}
			if !reflect.DeepEqual(native, reference[i]) {
				t.Fatalf("Readability results differ in fixture %q\nGo: %s\nTypeScript: %v", sample.Name, data, reference[i])
			}
		})
	}
}

const publishedReadability = `
import {readFileSync} from 'node:fs';
import {extractReadable} from '@molecule/api-web-content-readability';
const examples=JSON.parse(readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(examples.map(({html,...options})=>extractReadable(html,options))));
`
