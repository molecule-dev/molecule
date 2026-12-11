package molecule_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-pdf/fpdf"

	"github.com/molecule-dev/molecule/go/bonds/pdf/molecule"
	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	"github.com/molecule-dev/molecule/go/core/pdf"
)

func TestHostedPDFWireContractAndRefusals(t *testing.T) {
	ctx := t.Context()
	local, err := pdfkit.New(pdfkit.Config{})
	if err != nil {
		t.Fatal(err)
	}
	document, err := local.FromHTML(ctx, "<p>Go fixture</p>", nil)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	encoded := base64.StdEncoding.EncodeToString(document)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-pdf-fixture" {
			t.Error("unexpected HTTP method or authorization")
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error("request did not carry JSON")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/services/pdf/from-html":
			if body["html"] == "invalid receipt" {
				_, _ = w.Write([]byte(`{"data":"bad","pageCount":1,"bytes":6,"mimeType":"application/pdf"}`))
				return
			}
			opt, _ := body["options"].(map[string]any)
			if body["html"] != "<p>Go fixture</p>" || opt["format"] != "Letter" {
				t.Error("HTML or page format missing from request")
			}
		case "/api/v1/services/pdf/merge":
			pdfs, _ := body["pdfs"].([]any)
			if len(pdfs) != 2 || pdfs[0] != encoded || pdfs[1] != encoded {
				t.Error("PDF wire bytes missing from merge request")
			}
		case "/api/v1/services/pdf/watermark":
			if body["pdf"] != encoded || body["text"] != "PRIVATE" {
				t.Error("PDF wire bytes or text missing from watermark request")
			}
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.budgetExceeded","error":"go-private-error-details"}`))
			return
		default:
			t.Error("unexpected hosted PDF endpoint")
		}
		_ = json.NewEncoder(w).Encode(molecule.Result{MIMEType: "application/pdf", Bytes: len(document), PageCount: 1, Data: encoded})
	}))
	defer server.Close()
	provider, err := molecule.New(molecule.Config{APIKey: "go-pdf-fixture", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	if r, err := provider.Render(ctx, "<p>Go fixture</p>", &pdf.Options{Format: pdf.Letter}); err != nil || r.PageCount != 1 || r.Data != encoded {
		t.Fatalf("hosted HTML rendering = %+v, %v", r, err)
	}
	if r, err := provider.Merge(ctx, [][]byte{document, document}); err != nil || !bytes.Equal(r, document) {
		t.Fatalf("hosted merge response length = %d, %v", len(r), err)
	}
	var failure *molecule.ServiceError
	if _, err := provider.AddWatermark(ctx, document, "PRIVATE", nil); !errors.As(err, &failure) || failure.Status != 402 ||
		failure.Key != "broker.error.budgetExceeded" || !strings.Contains(failure.Hint, "usage billing") ||
		strings.Contains(err.Error(), "go-private-error-details") {
		t.Fatalf("hosted watermark refusal = %v", err)
	}
	if _, err := provider.FromHTML(ctx, "invalid receipt", nil); !errors.As(err, &failure) || failure.Status != http.StatusBadGateway {
		t.Fatalf("invalid hosted receipt error = %v", err)
	}
	if _, err := provider.FromTemplate(ctx, "{{ title }}", nil, nil); !errors.As(err, &failure) ||
		failure.Status != http.StatusBadRequest || !strings.Contains(failure.Hint, "FromHTML") {
		t.Fatalf("template refusal = %v", err)
	}
	if _, err := provider.Render(ctx, strings.Repeat("😃", 1_000_001), nil); !errors.As(err, &failure) || failure.Status != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized HTML refusal = %v", err)
	}
	if n, err := provider.PageCount(ctx, document); err != nil || n != 1 || calls.Load() != 4 {
		t.Fatalf("local page count = %d, %v, hosted requests = %d", n, err, calls.Load())
	}
}

func TestHostedPDFAmbientScopeMetadataAndWatermarkSuccess(t *testing.T) {
	const key = "go-pdf-env-fixture"
	const title = "Go two-page PDF"
	created := time.Date(2026, 12, 9, 10, 30, 15, 0, time.UTC)
	modified := created.Add(3 * time.Hour)
	generated := fpdf.New("P", "mm", "A4", "")
	generated.SetTitle(title, true)
	generated.SetAuthor("Go Author", true)
	generated.SetSubject("Go Subject", true)
	generated.SetCreator("Go Creator", true)
	generated.SetCreationDate(created)
	generated.SetModificationDate(modified)
	generated.AddPage()
	generated.AddPage()
	var document bytes.Buffer
	if err := generated.Output(&document); err != nil {
		t.Fatal("could not encode the metadata fixture")
	}
	encoded := base64.StdEncoding.EncodeToString(document.Bytes())
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+key ||
			r.Header.Get("Content-Type") != "application/json" {
			t.Error("the hosted PDF request did not honor its authenticated scope")
		}
		switch r.URL.Path {
		case "/pdf/from-html":
			var request struct {
				HTML    string      `json:"html"`
				Options pdf.Options `json:"options"`
			}
			if json.NewDecoder(r.Body).Decode(&request) != nil || request.HTML != "<h1>Go fixture</h1>" ||
				!request.Options.Landscape || request.Options.Scale != 1.5 || request.Options.PageRanges != "1-2" ||
				request.Options.Margin == nil || request.Options.Margin.Top != "10mm" {
				t.Error("hosted PDF render options did not round trip")
			}
		case "/pdf/watermark":
			var request struct {
				PDF     string               `json:"pdf"`
				Text    string               `json:"text"`
				Options pdf.WatermarkOptions `json:"options"`
			}
			if json.NewDecoder(r.Body).Decode(&request) != nil || request.PDF != encoded || request.Text != "Go approval" ||
				request.Options.Color != "blue" || request.Options.FontSize == nil || *request.Options.FontSize != 24 ||
				request.Options.Opacity == nil || *request.Options.Opacity != 0 ||
				request.Options.Rotation == nil || *request.Options.Rotation != 0 {
				t.Error("hosted PDF watermark lost styling or explicit zero values")
			}
		default:
			t.Error("unexpected hosted PDF endpoint")
		}
		_ = json.NewEncoder(w).Encode(molecule.Result{Data: encoded, MIMEType: "application/pdf", Bytes: document.Len(), PageCount: 2})
	}))
	t.Cleanup(upstream.Close)
	t.Setenv("MOLECULE_SERVICES_URL", upstream.URL+"/")
	t.Setenv("MOLECULE_API_KEY", key)
	provider, err := molecule.New(molecule.Config{})
	if err != nil || provider.Name() != "molecule" {
		t.Fatal("could not configure the named hosted PDF provider")
	}
	options := &pdf.Options{Landscape: true, Scale: 1.5, PageRanges: "1-2", Margin: &pdf.Margin{Top: "10mm"}}
	ctx := t.Context()
	if got, err := provider.FromHTML(ctx, "<h1>Go fixture</h1>", options); err != nil || !bytes.Equal(got, document.Bytes()) {
		t.Fatal("hosted PDF rendering did not return the document bytes")
	}
	size, zero := 24.0, 0.0
	watermark := &pdf.WatermarkOptions{Color: "blue", FontSize: &size, Rotation: &zero, Opacity: &zero}
	if got, err := provider.AddWatermark(ctx, document.Bytes(), "Go approval", watermark); err != nil || !bytes.Equal(got, document.Bytes()) {
		t.Fatal("hosted watermarking did not return the document bytes")
	}
	metadata, err := provider.GetMetadata(ctx, document.Bytes())
	if err != nil || metadata.PageCount != 2 || metadata.Title != title || metadata.Author != "Go Author" ||
		metadata.Subject != "Go Subject" || metadata.Creator != "Go Creator" || metadata.CreationDate == nil ||
		!metadata.CreationDate.Equal(created) || metadata.ModificationDate == nil || !metadata.ModificationDate.Equal(modified) {
		t.Fatal("local metadata reading lost fields from the two-page document")
	}
	if _, err := provider.GetMetadata(ctx, []byte("go-invalid-pdf")); !errors.Is(err, pdf.ErrDocument) {
		t.Fatal("local metadata reading accepted malformed PDF bytes")
	}
	override, err := molecule.New(molecule.Config{ServicesURL: upstream.URL + "/go-other-service"})
	if err != nil {
		t.Fatal("could not configure the separate loopback scope")
	}
	var missing *molecule.ServiceError
	if _, err := override.Render(ctx, "<h1>Go fixture</h1>", nil); !errors.As(err, &missing) ||
		missing.Status != http.StatusUnauthorized || !strings.Contains(missing.Hint, "broker:pdf") || calls.Load() != 2 {
		t.Fatal("a separate endpoint inherited an ambient credential or lost its configuration guidance")
	}
	if _, err := molecule.New(molecule.Config{ServicesURL: "http://example.test", APIKey: key}); err == nil {
		t.Fatal("hosted PDF accepted a public plaintext endpoint")
	}
	secrets := molecule.SecretDefinitions()
	if len(secrets) != 1 || secrets[0].Key != "MOLECULE_API_KEY" || secrets[0].Required == nil || !*secrets[0].Required {
		t.Fatal("hosted PDF did not advertise its required project credential")
	}
}

func TestHostedPDFRejectsInvalidInputsBeforeNetwork(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(upstream.Close)
	provider, err := molecule.New(molecule.Config{APIKey: "go-pdf-local-check", ServicesURL: upstream.URL})
	if err != nil {
		t.Fatal("could not configure the hosted PDF validation fixture")
	}
	ctx := t.Context()
	document := make([]byte, molecule.MaxDocumentBytes+1)
	limit := document[:molecule.MaxDocumentBytes]
	for _, test := range []struct {
		name   string
		status int
		call   func() error
	}{
		{"empty HTML", 400, func() error { _, err := provider.Render(ctx, "", nil); return err }},
		{"empty merge", 400, func() error { _, err := provider.Merge(ctx, nil); return err }},
		{"empty merge entry", 400, func() error { _, err := provider.Merge(ctx, [][]byte{nil}); return err }},
		{"merge count", 413, func() error {
			_, err := provider.Merge(ctx, make([][]byte, molecule.MaxMergeInputs+1))
			return err
		}},
		{"individual document size", 413, func() error {
			_, err := provider.Merge(ctx, [][]byte{document})
			return err
		}},
		{"aggregate merge size", 413, func() error {
			_, err := provider.Merge(ctx, [][]byte{limit, limit, limit, limit})
			return err
		}},
		{"empty watermark document", 400, func() error {
			_, err := provider.AddWatermark(ctx, nil, "Go text", nil)
			return err
		}},
		{"oversized watermark document", 413, func() error {
			_, err := provider.AddWatermark(ctx, document, "Go text", nil)
			return err
		}},
		{"blank watermark", 400, func() error {
			_, err := provider.AddWatermark(ctx, []byte("go-pdf"), " \t", nil)
			return err
		}},
		{"long watermark", 400, func() error {
			_, err := provider.AddWatermark(ctx, []byte("go-pdf"), strings.Repeat("🧪", molecule.MaxWatermarkChars/2+1), nil)
			return err
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			var refusal *molecule.ServiceError
			if err := test.call(); !errors.As(err, &refusal) || refusal.Status != test.status {
				t.Fatalf("hosted PDF input returned the wrong refusal: %v", err)
			}
		})
	}
	if calls.Load() != 0 {
		t.Fatal("invalid PDF input contacted the hosted service")
	}
}
