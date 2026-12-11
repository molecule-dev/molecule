package fcm_test

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/pushnotifications/capture"
	"github.com/molecule-dev/molecule/go/bonds/pushnotifications/fcm"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func generateTestKeyPEM(t *testing.T) (*rsa.PrivateKey, string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal pkcs8: %v", err)
	}
	block := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	return key, string(block)
}

func TestFCMBuildJWTAndMessage(t *testing.T) {
	key, pemText := generateTestKeyPEM(t)
	escapedPEM := strings.ReplaceAll(pemText, "\n", `\n`)

	jwtStr, err := fcm.BuildServiceAccountJWT("fcm@example.iam.gserviceaccount.com", escapedPEM, "https://oauth2.googleapis.com/token", 1_700_000_000)
	if err != nil {
		t.Fatalf("BuildServiceAccountJWT failed: %v", err)
	}
	parts := strings.Split(jwtStr, ".")
	if len(parts) != 3 {
		t.Fatalf("expected 3 JWS segments, got %d", len(parts))
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode sig: %v", err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, digest[:], sig); err != nil {
		t.Fatalf("RS256 signature verification failed: %v", err)
	}

	ttl := 120
	msg := fcm.BuildFCMMessage("dev-tok-1", pushnotifications.Payload{
		Title: "Order ready",
		Options: &pushnotifications.Display{
			Body:  "Pickup at counter",
			Image: "https://cdn.example.com/order.png",
			Tag:   "orders",
			Icon:  "ic_order",
			Badge: "3",
			Data:  map[string]any{"orderId": 42, "status": "ready"},
		},
	}, &pushnotifications.Options{
		TTL:     &ttl,
		Urgency: pushnotifications.High,
		Topic:   "order-42",
	}, 1_700_000_000)

	inner := msg["message"].(map[string]any)
	if inner["token"] != "dev-tok-1" {
		t.Fatalf("unexpected token: %v", inner["token"])
	}
	data := inner["data"].(map[string]string)
	if data["orderId"] != "42" || data["status"] != "ready" {
		t.Fatalf("unexpected stringified data: %v", data)
	}
	android := inner["android"].(map[string]any)
	if android["priority"] != "high" || android["ttl"] != "120s" || android["collapse_key"] != "order-42" {
		t.Fatalf("unexpected android block: %v", android)
	}
	apns := inner["apns"].(map[string]any)
	apnsHeaders := apns["headers"].(map[string]string)
	if apnsHeaders["apns-priority"] != "10" || apnsHeaders["apns-expiration"] != "1700000120" || apnsHeaders["apns-collapse-id"] != "order-42" {
		t.Fatalf("unexpected apns headers: %v", apnsHeaders)
	}
	aps := apns["payload"].(map[string]any)["aps"].(map[string]any)
	if aps["badge"] != 3 {
		t.Fatalf("expected badge=3, got %v", aps["badge"])
	}

	silent := true
	silentMsg := fcm.BuildFCMMessage("dev-tok-2", pushnotifications.Payload{
		Title:   "Background sync",
		Options: &pushnotifications.Display{Silent: &silent},
	}, nil, 1_700_000_000)["message"].(map[string]any)
	if _, exists := silentMsg["notification"]; exists {
		t.Fatal("silent push should omit notification block")
	}
	silentAps := silentMsg["apns"].(map[string]any)["payload"].(map[string]any)["aps"].(map[string]any)
	if silentAps["content-available"] != 1 {
		t.Fatalf("expected content-available=1, got %v", silentAps["content-available"])
	}

	if defs := fcm.SecretDefinitions(); len(defs) != 4 {
		t.Fatalf("expected 4 secret definitions, got %d", len(defs))
	}
}

type recordingAnalytics struct {
	failures atomic.Int32
	ch       chan struct{}
}

func (r *recordingAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (r *recordingAnalytics) Track(_ context.Context, ev analytics.Event) error {
	if ev.Name == "bond.failure" {
		r.failures.Add(1)
		select {
		case r.ch <- struct{}{}:
		default:
		}
	}
	return nil
}
func (r *recordingAnalytics) Page(context.Context, analytics.PageView) error { return nil }

func TestFCMStubServerDeliveryCachingAndUnregistered(t *testing.T) {
	_, pemText := generateTestKeyPEM(t)
	var tokenCalls atomic.Int32
	var sendCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			tokenCalls.Add(1)
			time.Sleep(15 * time.Millisecond) // exercise concurrent refresh coalescing
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"access_token":"tok-abc","expires_in":3600}`))
		case "/v1/projects/demo-proj/messages:send":
			sendCalls.Add(1)
			if got := r.Header.Get("Authorization"); got != "Bearer tok-abc" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			var body struct {
				Message struct {
					Token string `json:"token"`
				} `json:"message"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Message.Token == "dead-token" {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"UNREGISTERED"}]}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"name":"projects/demo-proj/messages/123"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	reg := &bond.Registry{}
	tracker := &recordingAnalytics{ch: make(chan struct{}, 4)}
	if err := analytics.SetProvider(reg, tracker); err != nil {
		t.Fatalf("set analytics: %v", err)
	}
	webCap := capture.New(capture.Config{})
	if err := pushnotifications.SetProvider(reg, webCap); err != nil {
		t.Fatalf("set web push: %v", err)
	}

	provider, err := fcm.New(&fcm.Config{
		ProjectID:       "demo-proj",
		ClientEmail:     "fcm@demo-proj.iam.gserviceaccount.com",
		PrivateKey:      pemText,
		TokenURI:        srv.URL + "/token",
		EndpointBaseURL: srv.URL,
		HTTPClient:      srv.Client(),
		Registry:        reg,
	})
	if err != nil {
		t.Fatalf("fcm.New: %v", err)
	}
	if err := pushnotifications.SetNativeProvider(reg, pushnotifications.PlatformFCM, provider); err != nil {
		t.Fatalf("set native provider: %v", err)
	}

	// Concurrent SendMany coalesces token exchange to 1 call and normalizes UNREGISTERED to 410.
	batch := provider.SendMany(context.Background(), []string{"ok-1", "dead-token", "ok-2"}, pushnotifications.Payload{Title: "Hello"}, nil)
	if len(batch) != 3 {
		t.Fatalf("expected 3 results, got %d", len(batch))
	}
	if batch[0].Error != nil || batch[0].Result == nil || batch[0].Result.StatusCode != 200 {
		t.Fatalf("expected ok-1 success, got %+v", batch[0])
	}
	if batch[1].Error == nil || !pushnotifications.Gone(batch[1].Error) {
		t.Fatalf("expected dead-token 410 Gone error, got %+v", batch[1])
	}
	var pushErr *fcm.PushError
	if !errors.As(batch[1].Error, &pushErr) || pushErr.StatusCode != 410 || pushErr.FCMErrorCode != "UNREGISTERED" {
		t.Fatalf("expected PushError 410 UNREGISTERED, got %+v", batch[1].Error)
	}
	if batch[2].Error != nil || batch[2].Result == nil {
		t.Fatalf("expected ok-2 success, got %+v", batch[2])
	}
	if got := tokenCalls.Load(); got != 1 {
		t.Fatalf("expected 1 coalesced token exchange call, got %d", got)
	}
	select {
	case <-tracker.ch:
	case <-time.After(2 * time.Second):
		t.Fatal("expected bond.failure telemetry on UNREGISTERED send error")
	}

	// Mixed Web + FCM fan-out via pushnotifications.SendToDevices reuses cached token.
	mixed := pushnotifications.SendToDevices(context.Background(), reg, []pushnotifications.DeviceTarget{
		{
			ID:           "web-1",
			PushPlatform: "web",
			PushSubscription: pushnotifications.Subscription{
				Endpoint: "https://push.example.com/sub/1",
				Keys:     pushnotifications.Keys{P256DH: "p256", Auth: "auth"},
			},
		},
		{
			ID:               "android-1",
			PushPlatform:     "fcm",
			PushSubscription: pushnotifications.NativeSubscription{RegistrationID: "ok-3", RegistrationType: "FCM"},
		},
	}, pushnotifications.Payload{Title: "Mixed"}, nil)
	if len(mixed) != 2 || mixed[0].Error != nil || mixed[1].Error != nil {
		t.Fatalf("expected both mixed deliveries to succeed, got %+v", mixed)
	}
	if got := tokenCalls.Load(); got != 1 {
		t.Fatalf("expected cached token reuse, got %d token calls", got)
	}

	// ClearTokenCache forces a fresh token exchange.
	provider.ClearTokenCache()
	if _, err := provider.Send(context.Background(), "ok-4", pushnotifications.Payload{Title: "Fresh"}, nil); err != nil {
		t.Fatalf("send after ClearTokenCache failed: %v", err)
	}
	if got := tokenCalls.Load(); got != 2 {
		t.Fatalf("expected 2 token exchange calls after ClearTokenCache, got %d", got)
	}
}
