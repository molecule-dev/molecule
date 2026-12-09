package pdfjs

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/documenttext/internal/doctest"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestNativePDFTextPagesMetadataAndBounds(t *testing.T) {
	client, err := New(Config{MaxPages: 2})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := documenttext.ExtractDocumentText(t.Context(), registry, doctest.Paged(3), documenttext.Options{}); !errors.Is(err, documenttext.ErrProvider) {
		t.Fatal("document extraction did not surface a missing bond")
	}
	if err := documenttext.SetProvider(registry, client); err != nil || !documenttext.HasProvider(registry) {
		t.Fatal("document text provider did not register through the typed API")
	}
	input := doctest.Paged(3)
	result, err := documenttext.ExtractDocumentText(t.Context(), registry, input, documenttext.Options{})
	if err != nil || result.PageCount != 3 || result.PagesOmitted != 1 || result.Truncated || len(result.Pages) != 2 ||
		result.Pages[1].PageNumber != 2 || result.Pages[1].Text != "Go page 2" || result.Text != "Go page 1\n\nGo page 2" ||
		result.Info == nil || result.Info.Title != "go-document" || result.Info.Author != "Go fixture" {
		t.Fatalf("native parser lost text, page order, or metadata: error=%v", err)
	}
	less, err := New(Config{MaxTextChars: 10})
	if err != nil {
		t.Fatal(err)
	}
	hide := false
	result, err = less.Extract(t.Context(), input, documenttext.Options{MaxPages: 3, IncludePages: &hide})
	if err != nil || result.PageCount != 3 || result.PagesOmitted != 3 || result.Pages == nil ||
		len(result.Pages) != 0 || !result.Truncated || result.Text != "Go page 1\n" {
		t.Fatal("text truncation or hidden pages changed the published contract")
	}
	if _, err := client.Extract(t.Context(), input, documenttext.Options{MaxPages: 501}); !errors.Is(err, documenttext.ErrInput) {
		t.Fatal("extraction accepted an invalid maximum page limit")
	}
	if _, err := client.Extract(t.Context(), documenttext.Input{Data: []byte("go-malformed-pdf")}, documenttext.Options{}); !errors.Is(err, documenttext.ErrPDF) {
		t.Fatal("malformed PDF did not produce the sanitized parse error")
	}
}

func TestNativePDFMatchesTypeScriptInvoiceFixture(t *testing.T) {
	// Same PDFKit document as the TypeScript provider contract fixture.
	fixture, err := os.ReadFile("testdata/go-invoice.pdf")
	if err != nil {
		t.Fatal(err)
	}
	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	result, err := client.Extract(t.Context(), documenttext.Input{Data: fixture}, documenttext.Options{})
	const want = "INVOICE #2026-11-25\nAcme GmbH\nTOTAL 42.00 EUR"
	if err != nil || result.Text != want || len(result.Pages) != 1 || result.Pages[0] != (documenttext.Page{PageNumber: 1, Text: want}) ||
		result.PageCount != 1 || result.PagesOmitted != 0 || result.Truncated ||
		result.Info == nil || result.Info.Producer != "PDFKit" || result.Info.Creator != "PDFKit" {
		t.Fatalf("PDFKit fixture extraction differed from the source contract: %v", err)
	}
}

func TestNativePDFDecryptsSyntheticDocument(t *testing.T) {
	fixture, err := os.ReadFile("testdata/go-encrypted.pdf")
	if err != nil {
		t.Fatal("synthetic encrypted fixture was missing")
	}
	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	input := documenttext.Input{Data: fixture}
	if _, err := client.Extract(t.Context(), input, documenttext.Options{}); !errors.Is(err, documenttext.ErrPassword) {
		t.Fatal("encrypted PDF was accepted without its password")
	}
	wrong := "go-invalid-fixture"
	input.Password = &wrong
	if _, err := client.Extract(t.Context(), input, documenttext.Options{}); !errors.Is(err, documenttext.ErrPassword) ||
		strings.Contains(err.Error(), wrong) {
		t.Fatal("invalid fixture password was accepted or included in the error")
	}
	known := "go-fixture-password"
	input.Password = &known
	out, err := client.Extract(t.Context(), input, documenttext.Options{})
	if err != nil || len(out.Pages) != 1 || out.PageCount != 1 || out.PagesOmitted != 0 || strings.TrimSpace(out.Text) != "Go encrypted page" {
		t.Fatalf("native provider did not extract the synthetic encrypted document: parsed=%t pages=%d count=%d",
			err == nil, len(out.Pages), out.PageCount)
	}
}

func TestPDFMetadataEncodings(t *testing.T) {
	for raw, expected := range map[string]string{
		"Go \x8dPDF\x8e \xa0":          "Go “PDF” €",
		"\xfe\xff\x00\x47\x00\x6f":     "Go",
		"\xff\xfe\x47\x00\x6f\x00":     "Go",
		"\xef\xbb\xbfGo “PDF”":         "Go “PDF”",
		"\xfe\xff\x00\x47\x00\x6f\x01": "Go",
	} {
		if decoded := decodeMetadataString(raw); decoded != expected {
			t.Error("PDF metadata character encoding was not preserved")
		}
	}
	plain := "Go metadata"
	padded := plain + strings.Repeat("\x05", 5)
	if result := unpadMetadataString(padded); result != plain {
		t.Fatal("AESV2 metadata lost the original text during unpadding")
	}
	malformed := padded[:len(padded)-2] + "\x06\x05"
	if result := unpadMetadataString(malformed); result != malformed {
		t.Fatal("metadata without a valid padding suffix was shortened")
	}
}

func TestNativePDFCancellationAndLimits(t *testing.T) {
	if MaxPages != 500 || MaxTextChars != 500_000 || MaxPasswordChars != 256 {
		t.Fatal("PDF provider limits differ from the published service limits")
	}
	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	input := doctest.Paged(2)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	reader := contextReader{ctx: ctx, data: bytes.NewReader(input.Data)}
	buffer := make([]byte, 4)
	if n, err := reader.ReadAt(buffer, 0); err != nil || n != 4 || string(buffer) != "%PDF" {
		t.Fatalf("active reader couldn't read PDF header: n=%d err=%v", n, err)
	}
	cancel()
	if n, err := reader.ReadAt(buffer, 10); n != 0 || !errors.Is(err, context.Canceled) || string(buffer) != "%PDF" {
		t.Fatal("canceled reader touched the parser's buffer or lost the context error")
	}
	if _, err := client.Extract(ctx, input, documenttext.Options{}); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled extraction lost the context error")
	}
	if _, err := (*Provider)(nil).Extract(t.Context(), input, documenttext.Options{}); !errors.Is(err, documenttext.ErrInput) {
		t.Fatal("nil provider did not return an input error")
	}
	bounded, err := New(Config{MaxPDFBytes: len(input.Data) - 1})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bounded.Extract(t.Context(), input, documenttext.Options{}); !errors.Is(err, documenttext.ErrInput) {
		t.Fatal("extraction accepted a document that exceeded the configured byte limit")
	}
}
