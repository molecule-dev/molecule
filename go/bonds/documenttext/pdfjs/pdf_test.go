package pdfjs

import (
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
