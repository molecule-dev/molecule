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
		failure.Key != "broker.error.budgetExceeded" || strings.Contains(err.Error(), "go-private-error-details") {
		t.Fatalf("hosted watermark refusal = %v", err)
	}
	if _, err := provider.FromHTML(ctx, "invalid receipt", nil); !errors.As(err, &failure) || failure.Status != http.StatusBadGateway {
		t.Fatalf("invalid hosted receipt error = %v", err)
	}
	if _, err := provider.FromTemplate(ctx, "{{ title }}", nil, nil); !errors.As(err, &failure) || failure.Status != http.StatusBadRequest {
		t.Fatalf("template refusal = %v", err)
	}
	if _, err := provider.Render(ctx, strings.Repeat("😃", 1_000_001), nil); !errors.As(err, &failure) || failure.Status != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized HTML refusal = %v", err)
	}
	if n, err := provider.PageCount(ctx, document); err != nil || n != 1 || calls.Load() != 4 {
		t.Fatalf("local page count = %d, %v, hosted requests = %d", n, err, calls.Load())
	}
}
