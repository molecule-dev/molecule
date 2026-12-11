package hellosign

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/esign"
)

func TestPublishedHelloSignWireAndResultsMatchGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_HELLOSIGN_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published Dropbox Sign provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute path for the Dropbox Sign reference")
	}
	const key = "go-hellosign-fixture"
	const document = "%PDF-1.4\ngo-reference-document\n"
	const envelope = `{"signature_request":{"signature_request_id":"go-envelope","is_complete":true,"signatures":[{"signer_name":"Go Private","signer_email_address":"go-signer@example.invalid","signer_role":"Reviewer","status_code":"signed","signed_at":1796652010},{"status_code":"on_hold"}]}}`
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, ok := r.BasicAuth()
		if !ok || user != key || password != "" {
			t.Error("published and Go calls must use the project API key in Basic authentication")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /v3/signature_request/send", "POST /v3/signature_request/send_with_template":
			if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data") {
				if r.URL.Path != "/v3/signature_request/send" || r.ParseMultipartForm(1<<20) != nil ||
					r.FormValue("title") != "go-envelope" || r.FormValue("subject") != "go-envelope" ||
					r.FormValue("signers[0][email_address]") != "go-signer@example.invalid" || r.FormValue("cc_email_addresses[0]") != "go-cc@example.invalid" ||
					r.FormValue("message") != "go-message" || r.FormValue("test_mode") != "" {
					t.Error("multipart fields diverged from the published request")
				}
				file, header, err := r.FormFile("file[0]")
				if err != nil {
					t.Error("multipart signature request lost its file")
				} else {
					defer file.Close()
					body, err := io.ReadAll(file)
					if err != nil || header.Filename != "document.pdf" || header.Header.Get("Content-Type") != "application/octet-stream" || string(body) != document {
						t.Error("multipart filename, content type, or document bytes changed")
					}
				}
			} else {
				var body createRequest
				if json.NewDecoder(r.Body).Decode(&body) != nil || body.Title != "go-envelope" || body.Subject != "go-envelope" || body.Test ||
					body.Message != "go-message" || !reflect.DeepEqual(body.CC, []string{"go-cc@example.invalid"}) || len(body.Signers) != 1 || body.Signers[0].Email != "go-signer@example.invalid" {
					t.Error("JSON signature request lost the published recipient and message fields")
				} else if r.URL.Path == "/v3/signature_request/send" {
					if !reflect.DeepEqual(body.File, []string{"https://example.invalid/go-document.pdf"}) || len(body.Templates) != 0 {
						t.Error("hosted signature request used a different document")
					}
				} else if !reflect.DeepEqual(body.Templates, []string{"go-template"}) || body.Signers[0].Role != "Signer 1" ||
					!reflect.DeepEqual(body.Fields, []customField{{Name: "verified", Value: true}}) {
					t.Error("template fields or the default signer role changed")
				}
			}
			_, _ = io.WriteString(w, envelope)
		case "GET /v3/signature_request/go-envelope":
			_, _ = io.WriteString(w, envelope)
		case "GET /v3/signature_request/go-awaiting":
			_, _ = io.WriteString(w, `{"signature_request":{"signature_request_id":"go-awaiting","signatures":[{"status_code":"unfamiliar"}]}}`)
		case "GET /v3/signature_request/go-declined":
			_, _ = io.WriteString(w, `{"signature_request":{"signature_request_id":"go-declined","is_declined":true,"is_complete":true,"signatures":[{"status_code":"declined"}]}}`)
		case "GET /v3/signature_request/go-cancelled":
			_, _ = io.WriteString(w, `{"signature_request":{"signature_request_id":"go-cancelled","has_error":true,"signatures":[{"status_code":"expired"}]}}`)
		case "GET /v3/signature_request/files/go-envelope":
			if r.URL.Query().Get("file_type") != "pdf" {
				t.Error("both clients must explicitly request a signed PDF")
			}
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = io.WriteString(w, document)
		case "POST /v3/signature_request/cancel/go-envelope":
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, key)
		}
	}))
	defer server.Close()
	config := Config{APIKey: key, BaseURL: server.URL + "/v3", AllowLiveRequests: true}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if output := fmt.Sprintf("%v %#v %v %#v", config, config, provider, provider); strings.Contains(output, key) {
		t.Fatal("Dropbox Sign credentials were included in a diagnostic value")
	}
	input := esign.CreateInput{Title: "go-envelope", Message: "go-message", Signers: []esign.Signer{{Name: "Go Private", Email: "go-signer@example.invalid"}}, CCs: []string{"go-cc@example.invalid"}}
	results := make([]esign.SignatureRequest, 0, 7)
	for _, doc := range []esign.Document{
		esign.Bytes(document), esign.Hosted{URL: "https://example.invalid/go-document.pdf"},
		esign.Template{ID: "go-template", Prefill: map[string]any{"verified": true}},
	} {
		input.Document = doc
		created, err := provider.CreateSignatureRequest(t.Context(), input)
		if err != nil {
			t.Fatal(err)
		}
		results = append(results, created)
	}
	for _, id := range []string{"go-envelope", "go-awaiting", "go-declined", "go-cancelled"} {
		status, err := provider.GetSignatureRequest(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		results = append(results, status)
	}
	file, err := provider.GetSignedDocument(t.Context(), "go-envelope")
	if err != nil || provider.CancelSignatureRequest(t.Context(), "go-envelope") != nil {
		t.Fatal("Go signature lifecycle could not download and cancel the request")
	}
	if _, err := provider.GetSignatureRequest(t.Context(), "go-not-authorized"); err == nil || strings.Contains(err.Error(), key) {
		t.Fatal("Go did not safely report the rejected API request")
	}
	var payload struct {
		Request json.RawMessage `json:"signature_request"`
	}
	if err := json.Unmarshal([]byte(envelope), &payload); err != nil {
		t.Fatal(err)
	}
	kinds := []string{"signature_request_signed", "signature_request_all_signed", "signature_request_declined",
		"signature_request_canceled", "signature_request_cancelled", "signature_request_expired", "go-new-event"}
	callbacks := make([]map[string]string, 0, len(kinds))
	events := make([]esign.Event, 0, len(kinds))
	for _, kind := range kinds {
		const at = "1796652010"
		mac := hmac.New(sha256.New, []byte(key))
		_, _ = io.WriteString(mac, at+kind)
		payloadJSON, err := json.Marshal(map[string]any{"signature_request": payload.Request, "event": map[string]any{
			"event_time": at, "event_type": kind, "event_hash": hex.EncodeToString(mac.Sum(nil)), "event_metadata": map[string]string{"related_signature_id": "go-signature"},
		}})
		if err != nil {
			t.Fatal(err)
		}
		callbacks = append(callbacks, map[string]string{"json": string(payloadJSON)})
		event, err := provider.ProcessWebhook(t.Context(), nil, payloadJSON)
		if err != nil || event.SignerEmail != "go-signer@example.invalid" {
			t.Fatal("Go did not normalize the authenticated callback")
		}
		events = append(events, event)
	}
	goJSON, err := json.Marshal(map[string]any{"requests": results, "file": string(file), "events": events, "secrets": SecretDefinitions()})
	if err != nil {
		t.Fatal(err)
	}
	callbackJSON, err := json.Marshal(callbacks)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedHelloSign, server.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), APIKeyName + "=" + key}
	command.Stdin = bytes.NewReader(callbackJSON)
	stdout, err := command.Output()
	var goValue, reference any
	if err != nil || json.Unmarshal(goJSON, &goValue) != nil || json.Unmarshal(stdout, &reference) != nil || !reflect.DeepEqual(goValue, reference) || calls.Load() != 20 {
		t.Fatal("Go and the published Dropbox Sign provider disagreed on the wire contract or normalized results")
	}
}

const publishedHelloSign = `
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { provider, esignHellosignSecretDefinitions as secrets } from '@molecule/api-esign-hellosign';
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input);
  assert.equal(url.origin, 'https://api.hellosign.com');
  return originalFetch(process.argv[1] + url.pathname + url.search, options);
};
const input = {title:'go-envelope', message:'go-message', signers:[{name:'Go Private',email:'go-signer@example.invalid'}], ccs:['go-cc@example.invalid']};
const requests = [];
for (const document of [Buffer.from('%PDF-1.4\ngo-reference-document\n'), {url:'https://example.invalid/go-document.pdf'}, {templateId:'go-template',prefill:{verified:true}}]) {
  requests.push(await provider.createSignatureRequest({...input,document}));
}
for (const id of ['go-envelope','go-awaiting','go-declined','go-cancelled']) requests.push(await provider.getSignatureRequest(id));
const file = (await provider.getSignedDocument('go-envelope')).toString('utf8');
await provider.cancelSignatureRequest('go-envelope');
await assert.rejects(provider.getSignatureRequest('go-not-authorized'), error => !String(error).includes(process.env.HELLOSIGN_API_KEY));
const callbacks = JSON.parse(readFileSync(0, 'utf8'));
const events = await Promise.all(callbacks.map(payload => provider.processWebhook({}, payload)));
process.stdout.write(JSON.stringify({requests,file,events,secrets}));
`
