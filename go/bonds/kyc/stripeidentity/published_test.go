package stripeidentity_test

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/kyc/stripeidentity"
	"github.com/molecule-dev/molecule/go/core/kyc"
)

func TestPublishedStripeIdentityProjection(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_STRIPE_IDENTITY_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned Stripe Identity TypeScript provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute Stripe Identity fixture path")
	}
	const webhookSecret = "go-identity-fixture-signing"
	const fixtureKey = "go-identity-fixture-api"
	const session = "vs_go_conformance"
	const body = `{"id":"evt_go_verified","type":"identity.verification_session.verified","data":{"object":{"id":"vs_go_conformance","type":"document","metadata":{"molecule_user_id":"go-owner","go-reason":"go-test"}}}}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+fixtureKey || r.Header.Get("Stripe-Version") != "2024-06-20" {
			t.Error("Stripe Identity provider did not send the fixture credentials and API version")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		const path = "/v1/identity/verification_sessions"
		switch r.Method + " " + r.URL.Path {
		case "POST " + path:
			if r.ParseForm() != nil || r.Form.Get("metadata[molecule_user_id]") != "go-owner" ||
				r.Form.Get("metadata[go-reason]") != "go-test" || r.Form.Get("metadata[molecule_verification_type]") != "document" ||
				r.Form.Get("return_url") != "https://example.test/go-return" || r.Form.Get("type") != "document" {
				t.Error("creation parameters did not preserve the Stripe Identity JSON-to-form contract")
			}
			_, _ = io.WriteString(w, `{"id":"vs_go_conformance","url":null,"expires_at":1800000000}`)
		case "GET " + path + "/" + session:
			_, _ = io.WriteString(w, `{"id":"vs_go_conformance","status":"requires_action","type":"document","last_error":{"code":"document_expired","reason":"Go fixture document expired."}}`)
		case "POST " + path + "/" + session + "/cancel":
			_, _ = io.WriteString(w, `{"id":"vs_go_conformance","status":"canceled","type":"document"}`)
		case "GET " + path + "/vs_go_missing":
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":{"code":"resource_missing","message":"go-private-provider-error"}}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := stripeidentity.New(stripeidentity.Config{BaseURL: server.URL, APIKey: fixtureKey,
		WebhookSecret: webhookSecret, IncludeRawWebhook: true})
	if err != nil {
		t.Fatal("could not initialize the Stripe Identity protocol fixture")
	}
	stamp := time.Now().Unix()
	mac := hmac.New(sha256.New, []byte(webhookSecret))
	_, _ = fmt.Fprintf(mac, "%d.%s", stamp, body)
	signature := fmt.Sprintf("t=%d,v1=%x", stamp, mac.Sum(nil))
	headers := http.Header{"Stripe-Signature": {signature}}
	ctx := t.Context()
	created, createErr := provider.CreateVerificationSession(ctx, kyc.CreateOptions{Type: kyc.Document, UserID: "go-owner",
		ReturnURL: "https://example.test/go-return", Metadata: map[string]string{"go-reason": "go-test"}})
	status, statusErr := provider.GetVerificationStatus(ctx, session)
	canceled, cancelErr := provider.CancelVerificationSession(ctx, session)
	event, webhookErr := provider.ProcessWebhook(ctx, headers, []byte(body))
	if errors.Join(createErr, statusErr, cancelErr, webhookErr) != nil {
		t.Fatal("the native provider did not complete the Stripe Identity contract")
	}
	_, err = provider.GetVerificationStatus(ctx, "vs_go_missing")
	var refusal *stripeidentity.APIError
	if !errors.As(err, &refusal) || refusal.Status != http.StatusNotFound || refusal.Code != "resource_missing" ||
		strings.Contains(err.Error(), "go-private-provider-error") {
		t.Fatal("Stripe Identity did not return a safe upstream error")
	}
	const source = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createProvider} from '@molecule/api-kyc-stripe-identity';
const body=readFileSync(0,'utf8');
const [base,signature]=process.argv.slice(1);
const provider=createProvider({apiBaseUrl:base,secretKey:'go-identity-fixture-api',webhookSecret:'go-identity-fixture-signing'});
const created=await provider.createVerificationSession({type:'document',userId:'go-owner',returnUrl:'https://example.test/go-return',metadata:{'go-reason':'go-test'}});
const status=await provider.getVerificationStatus('vs_go_conformance');
const canceled=await provider.cancelVerificationSession('vs_go_conformance');
const event=await provider.processWebhook({'stripe-signature':signature},body);
await assert.rejects(provider.getVerificationStatus('vs_go_missing'), {message:/status=404 code=resource_missing$/});
process.stdout.write(JSON.stringify({created,status,canceled,event}));
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", source, server.URL, signature)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = strings.NewReader(body)
	data, err := command.Output()
	var published map[string]any
	if err != nil || json.NewDecoder(bytes.NewReader(data)).Decode(&published) != nil {
		t.Fatal("the published Stripe Identity fixture did not complete the protocol checks")
	}
	wire, err := json.Marshal(map[string]any{"created": created, "status": status, "canceled": canceled, "event": event})
	var goResult map[string]any
	if err != nil || json.Unmarshal(wire, &goResult) != nil || !reflect.DeepEqual(goResult, published) {
		t.Fatal("the native and published KYC projections differed")
	}
}
