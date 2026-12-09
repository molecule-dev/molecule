package molecule

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/ocr"
)

func TestHostedOCRWireContractAndRedactedFailures(t *testing.T) {
	fixture := ocrtest.Picture(t)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/ocr/recognize" ||
			r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("unexpected hosted OCR request")
		}
		var payload map[string]string
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload["image"] != base64.StdEncoding.EncodeToString(fixture.Data) ||
			payload["mimeType"] != "image/png" || payload["language"] != "et" {
			t.Error("hosted OCR payload did not preserve the synthetic image and language")
		}
		w.Header().Set("Content-Type", "application/json")
		switch calls.Add(1) {
		case 1:
			_, _ = w.Write([]byte(`{"text":"go-result","pages":[{"pageNumber":1,"text":"go-result","confidence":0.75}]}`))
		case 2:
			w.Header().Set("Retry-After", "3")
			w.WriteHeader(402)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.unrecognizedProviderDetails","code":"broker.error.budgetExceeded","error":"go-private-provider-body"}`))
		case 3:
			_, _ = w.Write([]byte(`{"text":"go-invalid","pages":[]}`))
		case 4:
			_, _ = w.Write([]byte(`{"text":"","pages":[{"pageNumber":1,"text":""}]}`))
		case 5:
			_, _ = w.Write([]byte(`{"pages":[{"pageNumber":1,"text":""}]}`))
		case 6:
			_, _ = w.Write([]byte(`{"text":"","pages":[{"pageNumber":1}]}`))
		case 7:
			_, _ = w.Write([]byte(`[]`))
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.unrecognizedProviderDetails","error":"go-private-provider-body"}`))
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", ServicesURL: server.URL + "/api/v1/services/"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := client.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
	if err != nil || len(out.Pages) != 1 || out.Text != "go-result" || out.Pages[0].Confidence == nil || *out.Pages[0].Confidence != .75 {
		t.Fatal("expected hosted OCR to preserve page metadata")
	}
	_, err = client.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
	var refused *ServiceError
	if !errors.As(err, &refused) || refused.Status != http.StatusPaymentRequired || refused.Key != "broker.error.budgetExceeded" ||
		refused.RetryAfter == nil || *refused.RetryAfter != 3*time.Second || !strings.Contains(refused.Hint, "usage billing") ||
		strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("hosted OCR refusal did not preserve safe status and key")
	}
	_, err = client.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
	if !errors.As(err, &refused) || refused.Status != http.StatusBadGateway || refused.Key != "hostedServices.error.invalidResponse" {
		t.Fatal("malformed hosted OCR success was accepted")
	}
	out, err = client.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
	if err != nil || out.Text != "" || len(out.Pages) != 1 || out.Pages[0].Text != "" {
		t.Fatal("explicit empty OCR text did not retain its page")
	}
	for _, key := range []string{"hostedServices.error.invalidResponse", "hostedServices.error.invalidResponse", "hostedServices.error.upstreamFailed"} {
		_, err = client.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
		if !errors.As(err, &refused) || refused.Status != http.StatusBadGateway || refused.Key != key {
			t.Fatal("hosted OCR accepted a missing text field or invalid response envelope")
		}
	}
	_, err = client.Recognize(t.Context(), fixture, ocr.Options{Language: "et"})
	if !errors.As(err, &refused) || refused.Status != http.StatusForbidden || refused.Key != "" ||
		strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("a hosted OCR refusal exposed an unrecognized key or body")
	}
	_, err = client.Recognize(t.Context(), ocr.Input{Data: make([]byte, MaxImageBytes+1), MIMEType: "image/png"}, ocr.Options{})
	if !errors.As(err, &refused) || refused.Status != http.StatusRequestEntityTooLarge || calls.Load() != 8 {
		t.Fatal("oversized document was sent to hosted services")
	}
	if _, err := New(Config{APIKey: "go-fixture", ServicesURL: "http://example.test/ocr"}); err == nil {
		t.Fatal("accepted a public HTTP URL for a credentialed hosted service")
	}
}
