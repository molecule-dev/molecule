package pdfjs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/documenttext/internal/doctest"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
)

func TestPublishedPDFTextWire(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_PDF_TEXT_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published Molecule PDF text provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published PDF text provider")
	}
	invoice, err := os.ReadFile("testdata/go-invoice.pdf")
	if err != nil {
		t.Fatal(err)
	}
	locked, err := os.ReadFile("testdata/go-encrypted.pdf")
	if err != nil {
		t.Fatal(err)
	}
	password, wrong, empty, hide := "go-fixture-password", "go-wrong-fixture", "", false
	owner := "go-fixture-owner"
	var modern bytes.Buffer
	encryption := model.NewStatelessConfiguration()
	encryption.Offline = true
	encryption.PreserveInfoDict = true
	encryption.EncryptUsingAES, encryption.EncryptKeyLength = true, 256
	encryption.UserPW, encryption.OwnerPW, encryption.Permissions = password, owner, model.PermissionsAll
	if err := api.Encrypt(t.Context(), bytes.NewReader(invoice), &modern, encryption); err != nil {
		t.Fatalf("could not build the AES-256 PDF fixture: %v", err)
	}
	type request struct {
		Name         string  `json:"name"`
		Data         []byte  `json:"data"`
		Password     *string `json:"password,omitempty"`
		MaxTextChars int     `json:"maxTextChars,omitempty"`
		DefaultPages int     `json:"defaultPages,omitempty"`
		MaxPages     int     `json:"maxPages,omitempty"`
		IncludePages *bool   `json:"includePages,omitempty"`
	}
	inputs := []request{
		{Name: "invoice", Data: invoice},
		{Name: "hidden-and-truncated", Data: invoice, IncludePages: &hide, MaxTextChars: 5},
		{Name: "default-pages", Data: doctest.Paged(3).Data, DefaultPages: 1},
		{Name: "override-pages", Data: doctest.Paged(3).Data, DefaultPages: 1, MaxPages: 2},
		{Name: "line-position-operators", Data: doctest.TextOperators(`BT /F1 12 Tf 10 90 Td (Go first) Tj
0 -15 TD (Go second) Tj (Go third) ' 0 0 (Go fourth) " T* (Go fifth) Tj ET`).Data},
		{Name: "text-matrix-lines", Data: doctest.TextOperators(`BT /F1 12 Tf 1 0 0 1 10 90 Tm (Go first) Tj
1 0 0 1 10 77 Tm (Go second) Tj ET`).Data},
		{Name: "positioned-text-on-one-line", Data: doctest.TextOperators(`BT /F1 12 Tf 1 0 0 1 10 90 Tm (Go) Tj
1 0 0 1 36 90 Tm (spaced) Tj 55 0 Td (word) Tj ET`).Data},
		{Name: "rotated-text-on-one-line", Data: doctest.TextOperators(`BT /F1 12 Tf 0 1 -1 0 40 20 Tm (Go) Tj
0 1 -1 0 40 46 Tm (spaced) Tj 0 -15 Td (line 2) Tj ET`).Data},
		{Name: "scaled-text-on-one-line", Data: doctest.TextOperators(`BT /F1 12 Tf 1.5 0 0 0.75 10 90 Tm (Go) Tj
1.5 0 0 0.75 42 90 Tm (spaced) Tj ET`).Data},
		{Name: "rotated-text-past-page-edge", Data: doctest.TextOperators(`BT /F1 12 Tf 0 1 -1 0 40 20 Tm (Go) Tj
0 1 -1 0 40 46 Tm (spaced) Tj 0 -15 Td (second line) Tj ET`).Data},
		{Name: "inherited-crop-and-transformed-text", Data: doctest.CroppedText().Data},
		{Name: "kerning-and-word-spacing", Data: doctest.TextOperators(`BT /F1 12 Tf 10 90 Td
[(Go) -280 (spaced) -25 (word) 100 (!)] TJ ET`).Data},
		{Name: "nested-form-text", Data: doctest.FormText().Data},
		{Name: "inherited-form-font", Data: doctest.InheritedFormFont().Data},
		{Name: "compatibility-glyphs", Data: doctest.CompatibilityText().Data},
		{Name: "compatibility-glyphs-truncated", Data: doctest.CompatibilityText().Data, MaxTextChars: 3},
		{Name: "bidirectional-text", Data: doctest.BidirectionalText().Data},
		{Name: "restored-graphics-text-state", Data: doctest.GraphicsStateText().Data},
		{Name: "password", Data: locked, Password: &password},
		{Name: "wrong-password", Data: locked, Password: &wrong},
		{Name: "missing-password", Data: locked},
		{Name: "aes256-password", Data: modern.Bytes(), Password: &password},
		{Name: "aes256-owner", Data: modern.Bytes(), Password: &owner},
		{Name: "aes256-wrong-password", Data: modern.Bytes(), Password: &wrong},
		{Name: "aes256-missing-password", Data: modern.Bytes()},
		{Name: "empty-password", Data: invoice, Password: &empty},
		{Name: "invalid-max-pages", Data: invoice, MaxPages: 501},
		{Name: "empty-bytes", Data: []byte{}},
		{Name: "malformed-pdf", Data: []byte("<html>Go fixture</html>")},
	}
	raw, err := json.Marshal(inputs)
	if err != nil {
		t.Fatal(err)
	}
	const program = `
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const reference = join(process.argv[1], 'node_modules', '@molecule', 'api-document-text-pdfjs');
const pkg = JSON.parse(await readFile(join(reference, 'package.json'), 'utf8'));
assert.equal(pkg.version, '1.1.2');
const { createProvider } = await import(pathToFileURL(join(reference, 'dist', 'index.js')));
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const results = {};
for (const request of JSON.parse(Buffer.concat(chunks))) {
  const client = createProvider({ maxTextChars: request.maxTextChars, maxPages: request.defaultPages });
  try {
    const result = await client.extract({
      data: new Uint8Array(Buffer.from(request.data, 'base64')),
      password: request.password,
    }, { maxPages: request.maxPages, includePages: request.includePages });
    results[request.name] = { result };
  } catch (error) {
    const category = error.name === 'PasswordException' ? 'password' :
      error.name === 'InvalidPDFException' ? 'pdf' :
      /"password"|"maxPages"|non-empty PDF bytes/.test(error.message) ? 'input' : 'unknown';
    results[request.name] = { category };
  }
}
process.stdout.write('\ngo-pdf-text-proof ' + JSON.stringify(results));
`
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	node := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference)
	node.Env = []string{"PATH=" + os.Getenv("PATH")}
	node.Stdin = bytes.NewReader(raw)
	output, err := node.Output()
	if err != nil {
		t.Fatalf("published PDF text reference could not run: %v", err)
	}
	_, report, ok := bytes.Cut(output, []byte("\ngo-pdf-text-proof "))
	type outcome struct {
		Result   documenttext.Result `json:"result"`
		Category string              `json:"category"`
	}
	var want map[string]outcome
	if !ok || json.Unmarshal(report, &want) != nil || len(want) != len(inputs) {
		t.Fatal("published PDF text reference returned incomplete evidence")
	}
	for _, input := range inputs {
		t.Run(input.Name, func(t *testing.T) {
			client, err := New(Config{MaxTextChars: input.MaxTextChars, MaxPages: input.DefaultPages})
			if err != nil {
				t.Fatal(err)
			}
			result, err := client.Extract(t.Context(), documenttext.Input{Data: input.Data, Password: input.Password},
				documenttext.Options{MaxPages: input.MaxPages, IncludePages: input.IncludePages})
			got := outcome{Result: result}
			switch {
			case errors.Is(err, documenttext.ErrInput):
				got.Category = "input"
			case errors.Is(err, documenttext.ErrPassword):
				got.Category = "password"
			case errors.Is(err, documenttext.ErrPDF):
				got.Category = "pdf"
			case err != nil:
				t.Fatal("Go PDF text provider returned an unclassified error")
			}
			expected, present := want[input.Name]
			if !present || !reflect.DeepEqual(got, expected) {
				t.Errorf("Go and the published PDF provider differed: Go status %q, reference status %q; pages %d and %d, text equals %t",
					got.Category, expected.Category, got.Result.PageCount, expected.Result.PageCount, got.Result.Text == expected.Result.Text)
			}
		})
	}
}
