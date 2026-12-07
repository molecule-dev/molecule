package molecule

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/pushnotifications"
)

func TestHostedPushServiceProtocolAndVAPIDCache(t *testing.T) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal("could not generate fixture VAPID key")
	}
	public := base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes())
	var keyRequests, sends atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture-push" {
			t.Error("hosted push used incorrect authentication or method")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/services/push/vapid-key":
			if keyRequests.Add(1) == 1 {
				w.WriteHeader(503)
				_, _ = io.WriteString(w, `{"errorKey":"hostedServices.error.overloaded","error":"go-fixture-private"}`)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"publicKey": public})
		case "/api/v1/services/push/send":
			sends.Add(1)
			var body struct {
				Subscription pushnotifications.Subscription
				Payload      pushnotifications.Payload
				Options      *pushnotifications.Options
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Payload.Title != "go-hosted-push" ||
				body.Options == nil || body.Options.TTL == nil || *body.Options.TTL != 0 || body.Options.Topic != "go-topic" {
				t.Error("hosted push did not send the notification and explicit delivery settings")
				w.WriteHeader(400)
				return
			}
			if strings.HasSuffix(body.Subscription.Endpoint, "/go-gone") {
				_, _ = io.WriteString(w, `{"statusCode":410,"headers":{},"body":"gone"}`)
			} else {
				_, _ = io.WriteString(w, `{"statusCode":201,"headers":{"x-fixture":"go-accepted"},"body":""}`)
			}
		default:
			t.Error("hosted push request reached an unexpected path")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	p, err := New(Config{APIKey: "go-fixture-push", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil || p.PublicKey() != "" {
		t.Fatal("hosted client failed to initialize with an empty key cache")
	}
	var rejected *ServiceError
	if _, err := p.FetchPublicKey(t.Context()); !errors.As(err, &rejected) || rejected.Status != 503 || strings.Contains(err.Error(), "go-fixture-private") {
		t.Fatal("hosted key refusal did not retain a safe HTTP status")
	}
	var workers sync.WaitGroup
	for range 8 {
		workers.Go(func() {
			if actual, err := p.FetchPublicKey(t.Context()); err != nil || actual != public {
				t.Error("request failed to obtain the hosted public key")
			}
		})
	}
	workers.Wait()
	if keyRequests.Load() != 2 || p.PublicKey() != public {
		t.Fatal("failed key request was cached or overlapping requests were duplicated")
	}
	sub := pushnotifications.Subscription{Endpoint: "https://example.com/go-push", Keys: pushnotifications.Keys{P256DH: "go-fixture", Auth: "go-fixture"}}
	gone := sub
	gone.Endpoint = "https://example.com/go-gone"
	ttl := 0
	opts := &pushnotifications.Options{TTL: &ttl, Topic: "go-topic"}
	batch := p.SendMany(t.Context(), []pushnotifications.Subscription{sub, gone}, pushnotifications.Payload{Title: "go-hosted-push"}, opts)
	if len(batch) != 2 || batch[0].Result == nil || batch[0].Result.StatusCode != 201 ||
		batch[1].Result != nil || !pushnotifications.Gone(batch[1].Error) || sends.Load() != 2 {
		t.Fatal("hosted service lost dead-subscription or partial-delivery outcomes")
	}
	if _, err := p.GenerateVAPIDKeys(); !errors.Is(err, pushnotifications.ErrNoVAPIDKeys) {
		t.Fatal("hosted service returned an unusable local VAPID pair")
	}
	if _, err := p.Send(t.Context(), sub, pushnotifications.Payload{Title: strings.Repeat("x", 4000)}, opts); !errors.As(err, &rejected) ||
		rejected.Status != 413 || sends.Load() != 2 {
		t.Fatal("oversized hosted notification reached the service")
	}
}
