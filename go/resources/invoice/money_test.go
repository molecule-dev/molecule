package invoice

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestPublishedInvoiceDecimalTotals(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_INVOICE_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published TypeScript invoice resource")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published TypeScript invoice reference")
	}
	type sample struct {
		Name string     `json:"name"`
		Rate float64    `json:"rate"`
		Rows []LineItem `json:"rows"`
	}
	samples := []sample{
		{"subtotal half-cent", 0.5, []LineItem{{"go-fraction", 1, 1.005}}},
		{"product half-cent", 0, []LineItem{{"go-fraction", 1.5, 0.67}}},
		{"sum before rounding", 0, []LineItem{{"go-fraction-one", 1, 0.005}, {"go-fraction-two", 1, 0.005}}},
		{"half-cent tax", 10, []LineItem{{"go-fraction", 1, 0.05}}},
		{"scientific amounts", 6.25, []LineItem{{"go-exponent", 100_000, 1e-7}, {"go-subnormal", 1, 5e-324}}},
		{"highest amount", 0, []LineItem{{"go-maximum", 1, maxAmount}}},
		{"overflowing total", 0.01, []LineItem{{"go-maximum", 1, maxAmount}}},
	}
	input, err := json.Marshal(samples)
	if err != nil {
		t.Fatal(err)
	}
	const program = `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const entry = join(process.argv[1],'node_modules','@molecule','api-resource-invoice','dist','index.js');
const {computeTotals} = await import(pathToFileURL(entry));
const outputs = JSON.parse(readFileSync(0,'utf8')).map(({rows,rate}) => {
  try {
    return {totals:computeTotals(rows,rate)};
  } catch (error) {
    if (error?.errorKey !== 'invoice.invalidAmount') throw error;
    return {overflow:true};
  }
});
process.stdout.write(JSON.stringify(outputs));
`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, fixture)
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	raw, err := command.Output()
	if err != nil {
		t.Fatalf("published TypeScript invoice arithmetic failed: %v", err)
	}
	var reference []struct {
		Totals   Totals
		Overflow bool
	}
	if json.Unmarshal(raw, &reference) != nil || len(reference) != len(samples) {
		t.Fatal("the published invoice arithmetic returned unexpected JSON")
	}
	for index, item := range samples {
		t.Run(item.Name, func(t *testing.T) {
			actual, err := ComputeTotals(item.Rows, item.Rate)
			want := reference[index]
			if (err != nil) != want.Overflow || actual != want.Totals {
				t.Fatalf("Go totals %#v (%v) differ from published totals %#v (overflow: %v)", actual, err, want.Totals, want.Overflow)
			}
		})
	}
}
