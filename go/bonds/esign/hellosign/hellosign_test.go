package hellosign

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/esign"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestHelloSignDocumentModesAndRegistry(t *testing.T) {
	const key = "go-esign-fixture"
	document := []byte("%PDF-1.4\ngo-synthetic\n")
	var sends atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, ok := r.BasicAuth()
		if !ok || user != key || password != "" || r.Method != http.MethodPost {
			t.Error("Dropbox Sign request omitted Basic auth or POST")
		}
		sends.Add(1)
		if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data") {
			if r.URL.Path != "/v3/signature_request/send" || r.ParseMultipartForm(1<<20) != nil ||
				r.FormValue("signers[0][email_address]") != "go-signer@example.invalid" ||
				r.FormValue("cc_email_addresses[0]") != "go-copy@example.invalid" || r.FormValue("test_mode") != "1" {
				t.Error("multipart signature invitation lost its normalized fields")
			}
			file, headers, err := r.FormFile("file[0]")
			if err != nil {
				t.Error(err)
			} else {
				defer file.Close()
				body, err := io.ReadAll(file)
				if err != nil || headers.Filename != "document.pdf" || !bytes.Equal(body, document) {
					t.Error("multipart upload lost file bytes or filename")
				}
			}
		} else {
			var body createRequest
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Subject != "go-signing" || body.Title != "go-signing" ||
				len(body.Signers) != 1 || !body.Test {
				t.Error("JSON signature request did not preserve title, recipients, and default test mode")
			}
			switch r.URL.Path {
			case "/v3/signature_request/send":
				if len(body.File) != 1 || body.File[0] != "https://example.invalid/go-doc.pdf" {
					t.Error("hosted mode did not send the explicit file_url")
				}
			case "/v3/signature_request/send_with_template":
				if len(body.Templates) != 1 || body.Templates[0] != "go-template" || len(body.Fields) != 2 ||
					body.Fields[0].Name != "active" || body.Fields[0].Value != true ||
					body.Signers[0].Role != "Signer 1" {
					t.Error("template mode lost signer roles or custom field values")
				}
			default:
				t.Errorf("unsupported fixture route: %s", r.URL.Path)
			}
		}
		_, _ = w.Write([]byte(`{"signature_request":{"signature_request_id":"go-signature","signatures":[{"signer_name":"Go Test","signer_email_address":"go-signer@example.invalid","status_code":"awaiting_signature"}]}}`))
	}))
	defer server.Close()
	t.Setenv(APIKeyName, "")
	provider, err := New(Config{BaseURL: server.URL + "/v3"})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := esign.GetProvider(registry); !errors.Is(err, esign.ErrUnbonded) {
		t.Fatal("e-signature registry silently guessed a provider")
	}
	if err := esign.SetProvider(registry, provider); err != nil {
		t.Fatal(err)
	}
	active, err := esign.GetProvider(registry)
	if err != nil || !esign.HasProvider(registry) {
		t.Fatal("e-signature registry did not resolve the provider")
	}
	input := esign.CreateInput{
		Title: "go-signing", Signers: []esign.Signer{{Name: "Go Test", Email: "go-signer@example.invalid"}},
		CCs: []string{"go-copy@example.invalid"}, Message: "go invite fixture", Document: esign.Bytes(document),
	}
	if _, err := active.CreateSignatureRequest(t.Context(), input); err == nil || !strings.Contains(err.Error(), APIKeyName) || sends.Load() != 0 {
		t.Fatal("unconfigured signature adapter contacted an endpoint")
	}
	t.Setenv(APIKeyName, key)
	for _, doc := range []esign.Document{
		esign.Bytes(document), esign.Hosted{URL: "https://example.invalid/go-doc.pdf"},
		esign.Template{ID: "go-template", Prefill: map[string]any{"active": true, "version": 3}},
	} {
		input.Document = doc
		created, err := active.CreateSignatureRequest(t.Context(), input)
		if err != nil || created.ID != "go-signature" || created.Status != esign.AwaitingSignatures ||
			len(created.Signers) != 1 || created.Signers[0].Status != esign.SignerPending {
			t.Fatalf("document mode did not yield a normalized request: %v", err)
		}
	}
	input.Document = esign.Template{ID: "go-template", Prefill: map[string]any{"unexpected": []int{1}}}
	if _, err := active.CreateSignatureRequest(t.Context(), input); !errors.Is(err, ErrInput) || sends.Load() != 3 {
		t.Fatal("invalid template prefill reached the vendor")
	}
}

func TestHelloSignLifecycleAndSignedWebhook(t *testing.T) {
	const key = "go-esign-fixture"
	const document = "%PDF-1.4\ngo-completed\n"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/signature_request/go-id":
			_, _ = w.Write([]byte(`{"signature_request":{"signature_request_id":"go-id","is_complete":true,"signatures":[{"signer_name":"Go First","signer_email_address":"go-first@example.invalid","status_code":"signed","signed_at":0},{"signer_name":"Go Second","signer_email_address":"go-second@example.invalid","status_code":"signed","signed_at":2}]}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/signature_request/cancel/go-id":
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/signature_request/files/go-id" && r.URL.Query().Get("file_type") == "pdf":
			_, _ = w.Write([]byte(document))
		default:
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("go-vendor-diagnostic must not appear"))
		}
	}))
	defer server.Close()
	provider, err := New(Config{APIKey: key, BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	status, err := provider.GetSignatureRequest(t.Context(), "go-id")
	if err != nil || status.Status != esign.Signed || status.SignedAt != "1970-01-01T00:00:02.000Z" ||
		len(status.Signers) != 2 || status.Signers[0].SignedAt != "1970-01-01T00:00:00.000Z" {
		t.Fatalf("completed envelope lost one or more signer timestamps: %v", err)
	}
	if signed, err := provider.GetSignedDocument(t.Context(), "go-id"); err != nil || string(signed) != document {
		t.Fatalf("downloaded signed file changed: %v", err)
	}
	if err := provider.CancelSignatureRequest(t.Context(), "go-id"); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.GetSignatureRequest(t.Context(), "go-unavailable"); err == nil ||
		!strings.Contains(err.Error(), "HTTP 401") || strings.Contains(err.Error(), "go-vendor-diagnostic") {
		t.Fatal("upstream access error did not preserve safe status metadata")
	}
	const at = "1796652000"
	const kind = "signature_request_canceled"
	mac := hmac.New(sha256.New, []byte(key))
	_, _ = mac.Write([]byte(at + kind))
	payload, err := json.Marshal(map[string]any{
		"event": map[string]string{"event_time": at, "event_type": kind, "event_hash": hex.EncodeToString(mac.Sum(nil))},
		"signature_request": map[string]any{
			"signature_request_id": "go-id", "signatures": []map[string]string{{"signer_email_address": "go-first@example.invalid"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	form, err := json.Marshal(map[string]string{"json": string(payload)})
	if err != nil {
		t.Fatal(err)
	}
	for _, incoming := range [][]byte{payload, form} {
		event, err := provider.ProcessWebhook(t.Context(), nil, incoming)
		if err != nil || event.Type != esign.RequestCancelled || event.SignatureRequestID != "go-id" ||
			event.SignerEmail != "go-first@example.invalid" || !bytes.Equal(event.Raw, payload) {
			t.Fatalf("signed webhook did not normalize the form payload: %v", err)
		}
	}
	tampered := bytes.Replace(payload, []byte(kind), []byte("signature_request_expired"), 1)
	if _, err := provider.ProcessWebhook(t.Context(), nil, tampered); !errors.Is(err, ErrSignature) {
		t.Fatal("webhook with an altered authenticated event type was accepted")
	}
	if _, err := provider.ProcessWebhook(t.Context(), nil, []byte(`{"event":{"event_hash":"zzzz"}}`)); !errors.Is(err, ErrSignature) {
		t.Fatal("malformed signature was not rejected")
	}
}
