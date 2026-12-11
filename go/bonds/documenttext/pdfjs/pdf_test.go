package pdfjs

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/documenttext/internal/doctest"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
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

func syntheticPDF(objects []string) []byte {
	var data strings.Builder
	data.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objects))
	for i, entry := range objects {
		offsets[i] = data.Len()
		fmt.Fprintf(&data, "%d 0 obj\n%s\nendobj\n", i+1, entry)
	}
	xref := data.Len()
	fmt.Fprintf(&data, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, start := range offsets {
		fmt.Fprintf(&data, "%010d 00000 n \n", start)
	}
	fmt.Fprintf(&data, "trailer\n<< /Size %d /Root 1 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, len(objects), xref)
	return []byte(data.String())
}

func TestNativePDFConfigAndInputValidation(t *testing.T) {
	ctx := t.Context()
	for _, bad := range []Config{
		{MaxPages: -1},
		{MaxPages: MaxPages + 1},
		{MaxTextChars: -1},
		{MaxTextChars: MaxTextChars + 1},
		{MaxPDFBytes: -1},
		{MaxPDFBytes: 64<<20 + 1},
	} {
		if _, err := New(bad); !errors.Is(err, documenttext.ErrInput) {
			t.Fatalf("New(%+v) = %v, want ErrInput", bad, err)
		}
	}

	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	if client.Name() != "pdfjs" {
		t.Fatalf("provider name = %q, want pdfjs", client.Name())
	}

	invoice, err := os.ReadFile("testdata/go-invoice.pdf")
	if err != nil {
		t.Fatal(err)
	}
	empty := ""
	tooLong := strings.Repeat("a", MaxPasswordChars+1)
	for _, tc := range []struct {
		name string
		in   documenttext.Input
		opts documenttext.Options
	}{
		{"empty-data", documenttext.Input{}, documenttext.Options{}},
		{"empty-password", documenttext.Input{Data: invoice, Password: &empty}, documenttext.Options{}},
		{"long-password", documenttext.Input{Data: invoice, Password: &tooLong}, documenttext.Options{}},
		{"negative-max-pages", documenttext.Input{Data: invoice}, documenttext.Options{MaxPages: -1}},
		{"over-max-pages", documenttext.Input{Data: invoice}, documenttext.Options{MaxPages: MaxPages + 1}},
	} {
		if _, err := client.Extract(ctx, tc.in, tc.opts); !errors.Is(err, documenttext.ErrInput) {
			t.Fatalf("%s: got %v, want ErrInput", tc.name, err)
		}
	}

	// Password supplied for an unencrypted PDF succeeds cleanly.
	pw := "unused-secret"
	if res, err := client.Extract(ctx, documenttext.Input{Data: invoice, Password: &pw}, documenttext.Options{}); err != nil || !strings.Contains(res.Text, "TOTAL 42.00 EUR") {
		t.Fatalf("unencrypted PDF with password failed: %v", err)
	}

	// Blank page (no /Contents) and non-string metadata (/Title 42) still yield empty page text and sibling /Author.
	blank := syntheticPDF([]string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
		"<< /Title 42 /Author (  Alice  ) /Subject (   ) >>",
	})
	res, err := client.Extract(ctx, documenttext.Input{Data: blank}, documenttext.Options{})
	if err != nil || res.PageCount != 1 || res.PagesOmitted != 0 || len(res.Pages) != 1 || res.Text != "" {
		t.Fatalf("blank page extraction = %+v, %v", res, err)
	}
	if res.Info == nil || res.Info.Title != "" || res.Info.Author != "Alice" || res.Info.Subject != "" {
		t.Fatalf("non-string or whitespace metadata = %+v", res.Info)
	}
}

func TestNativePDFLayoutFormsBidiAndNormalization(t *testing.T) {
	ctx := t.Context()
	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		in   documenttext.Input
		want string
	}{
		{
			name: "line-position-operators",
			in: doctest.TextOperators(`BT /F1 12 Tf 10 90 Td (Go first) Tj
0 -15 TD (Go second) Tj (Go third) ' 0 0 (Go fourth) " T* (Go fifth) Tj ET`),
			want: "Go first\nGo second\nGo third\nGo fourth\nGo fifth",
		},
		{
			name: "text-matrix-lines",
			in: doctest.TextOperators(`BT /F1 12 Tf 1 0 0 1 10 90 Tm (Go first) Tj
1 0 0 1 10 77 Tm (Go second) Tj ET`),
			want: "Go first\nGo second",
		},
		{
			name: "positioned-text-on-one-line",
			in: doctest.TextOperators(`BT /F1 12 Tf 1 0 0 1 10 90 Tm (Go) Tj
1 0 0 1 36 90 Tm (spaced) Tj 55 0 Td (word) Tj ET`),
			want: "Go spaced word",
		},
		{
			name: "rotated-text-on-one-line",
			in: doctest.TextOperators(`BT /F1 12 Tf 0 1 -1 0 40 20 Tm (Go) Tj
0 1 -1 0 40 46 Tm (spaced) Tj 0 -15 Td (line 2) Tj ET`),
			want: "Go spaced\nline 2",
		},
		{
			name: "scaled-text-on-one-line",
			in: doctest.TextOperators(`BT /F1 12 Tf 1.5 0 0 0.75 10 90 Tm (Go) Tj
1.5 0 0 0.75 42 90 Tm (spaced) Tj ET`),
			want: "Go spaced",
		},
		{
			name: "kerning-and-word-spacing",
			in:   doctest.TextOperators(`BT /F1 12 Tf 10 90 Td [(Go) -280 (spaced) -25 (word) 100 (!)] TJ ET`),
			want: "Go spacedword!",
		},
		{
			name: "nested-form-text",
			in:   doctest.FormText(),
			want: "Go page textGo outer formGo nested form\nGo nested continuation\nGo final text",
		},
		{
			name: "inherited-form-font",
			in:   doctest.InheritedFormFont(),
			want: "Go firstGo café",
		},
		{
			name: "graphics-state-restore",
			in:   doctest.GraphicsStateText(),
			want: "Go first\nGo\nAB restored",
		},
		{
			name: "cropped-and-transformed",
			in:   doctest.CroppedText(),
			want: "Visib\nafter transform\nafter restore",
		},
		{
			name: "compatibility-glyphs",
			in:   doctest.CompatibilityText(),
			want: "Offi μΩſt①é",
		},
		{
			name: "bidirectional-text",
			in:   doctest.BidirectionalText(),
			want: "אבג\nGolaGol 123 אבג",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := client.Extract(ctx, tc.in, documenttext.Options{})
			if err != nil {
				t.Fatalf("Extract(%s) failed: %v", tc.name, err)
			}
			if res.Text != tc.want {
				t.Fatalf("Extract(%s) = %q, want %q", tc.name, res.Text, tc.want)
			}
		})
	}
}

func TestNativePDFAES256Decryption(t *testing.T) {
	ctx := t.Context()
	invoice, err := os.ReadFile("testdata/go-invoice.pdf")
	if err != nil {
		t.Fatal(err)
	}
	userPW, ownerPW, wrongPW := "go-aes256-user", "go-aes256-owner", "go-aes256-wrong"
	var encrypted bytes.Buffer
	cfg := model.NewStatelessConfiguration()
	cfg.Offline = true
	cfg.PreserveInfoDict = true
	cfg.EncryptUsingAES = true
	cfg.EncryptKeyLength = 256
	cfg.UserPW = userPW
	cfg.OwnerPW = ownerPW
	cfg.Permissions = model.PermissionsAll
	if err := api.Encrypt(ctx, bytes.NewReader(invoice), &encrypted, cfg); err != nil {
		t.Fatalf("failed to build AES-256 fixture: %v", err)
	}

	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	const want = "INVOICE #2026-11-25\nAcme GmbH\nTOTAL 42.00 EUR"

	if _, err := client.Extract(ctx, documenttext.Input{Data: encrypted.Bytes()}, documenttext.Options{}); !errors.Is(err, documenttext.ErrPassword) {
		t.Fatalf("missing AES-256 password = %v, want ErrPassword", err)
	}
	if _, err := client.Extract(ctx, documenttext.Input{Data: encrypted.Bytes(), Password: &wrongPW}, documenttext.Options{}); !errors.Is(err, documenttext.ErrPassword) || strings.Contains(err.Error(), wrongPW) {
		t.Fatalf("wrong AES-256 password = %v, want sanitized ErrPassword", err)
	}
	res, err := client.Extract(ctx, documenttext.Input{Data: encrypted.Bytes(), Password: &userPW}, documenttext.Options{})
	if err != nil || res.Text != want || res.Info == nil || res.Info.Producer != "PDFKit" {
		t.Fatalf("AES-256 user password extraction = %+v, %v", res, err)
	}
	resOwner, err := client.Extract(ctx, documenttext.Input{Data: encrypted.Bytes(), Password: &ownerPW}, documenttext.Options{})
	if err != nil || resOwner.Text != want {
		t.Fatalf("AES-256 owner password extraction = %+v, %v", resOwner, err)
	}
}
