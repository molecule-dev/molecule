package invoice

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type invoicePageStore struct {
	database.TransactionalDataStore
	options database.FindOptions
}

func (*invoicePageStore) Count(context.Context, string, []database.Condition) (int64, error) {
	return 50_000, nil
}

func (store *invoicePageStore) FindMany(_ context.Context, _ string, options database.FindOptions) ([]database.Record, error) {
	store.options = options
	return nil, nil
}

func TestInvoicePagePreservesWireLimitAndBoundsRead(t *testing.T) {
	store := new(invoicePageStore)
	service, err := New(store, nil)
	if err != nil {
		t.Fatal(err)
	}
	page, err := service.List(t.Context(), "00000000-0000-4000-8000-000000000001", Query{Page: 2, Limit: 20_000})
	if err != nil || page.Limit != 20_000 || page.Total != 50_000 || store.options.Limit == nil ||
		*store.options.Limit != 10_000 || store.options.Offset != 20_000 {
		t.Fatal("invoice page must retain its requested offset and bound the database read")
	}
}

func TestPublishedInvoiceValidationWire(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_INVOICE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the published TypeScript invoice validator")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published TypeScript invoice validator")
	}
	type sample struct {
		Operation string `json:"operation"`
		Payload   string `json:"payload"`
	}
	samples := []sample{
		{"create", `[]`},
		{"create", `{}`},
		{"create", `{"client_id":[],"items":[{"description":[],"quantity":0,"unit_price":-1}],"due_date":null,"notes":{},"tax_rate":101,"currency":"xx"}`},
		{"create", `{"client_id":"go-client","items":[null,{"description":"go-item","quantity":"1","unit_price":1e10}]}`},
		{"create", `{"client_id":"go-client","items":[]}`},
		{"create", `{"client_id":"go-client","items":[{"description":"go-item","quantity":1,"unit_price":1}],"currency":"🐱🐱🐱","user_id":"go-ignored"}`},
		{"update", `{"items":null,"tax_rate":"go-invalid","currency":null,"status":"go-invalid"}`},
		{"update", `{"items":[],"status":"void"}`},
		{"payment", `{"amount":null}`},
		{"payment", `{"amount":0}`},
		{"payment", `{"amount":1e309}`},
		{"payment", `{"amount":-1e309}`},
	}
	encoded, err := json.Marshal(samples)
	if err != nil {
		t.Fatal(err)
	}
	const program = `
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const entry = join(process.argv[1],'node_modules','@molecule','api-resource-invoice','dist','validation.js');
const {invoiceCreateSchema,invoiceUpdateSchema,recordPaymentSchema} = await import(pathToFileURL(entry));
const schemas = {create:invoiceCreateSchema,update:invoiceUpdateSchema,payment:recordPaymentSchema};
const result = JSON.parse(readFileSync(0,'utf8')).map(({operation,payload})=>{
  const checked = schemas[operation].safeParse(JSON.parse(payload));
  return checked.success ? [] : checked.error.issues.map(issue=>({
    field:issue.path.join('.'),code:issue.code,message:issue.message
  }));
});
process.stdout.write(JSON.stringify(result));
`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference)
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(encoded)
	raw, err := command.Output()
	if err != nil {
		t.Fatalf("published TypeScript invoice validator failed: %v", err)
	}
	var expected [][]validation.Issue
	if json.Unmarshal(raw, &expected) != nil || len(expected) != len(samples) {
		t.Fatal("published invoice validator returned unexpected diagnostics")
	}
	for i, sample := range samples {
		payload := json.RawMessage(sample.Payload)
		var actual []validation.Issue
		switch sample.Operation {
		case "create":
			_, actual = DecodeCreate(payload)
		case "update":
			_, actual = DecodeUpdate(payload)
		case "payment":
			_, actual = DecodePayment(payload)
		}
		if !slices.Equal(actual, expected[i]) {
			t.Errorf("sample %d (%s) returned issues %+v, expected %+v", i, sample.Operation, actual, expected[i])
		}
	}
}
