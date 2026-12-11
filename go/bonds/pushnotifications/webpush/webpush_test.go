package webpush

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/core/pushnotifications"
)

func TestWebPushConfigurationPrecedenceAndRedaction(t *testing.T) {
	t.Setenv("VAPID_PUBLIC_KEY", "")
	t.Setenv("VAPID_PRIVATE_KEY", "")
	t.Setenv("VAPID_EMAIL", "mailto:original@example.test")
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	keys, err := provider.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("VAPID_PRIVATE_KEY", keys.PrivateKey)
	t.Setenv("VAPID_PUBLIC_KEY", keys.PublicKey)
	config := Config{VAPID: &pushnotifications.VAPIDConfig{Subject: "mailto:go-override@example.test"}}
	provider, err = New(config)
	if err != nil {
		t.Fatal("explicit contact with ambient signing keys was rejected")
	}
	identity, err := provider.identity()
	if err != nil || identity.Subject != "go-override@example.test" || provider.PublicKey() != keys.PublicKey {
		t.Fatal("effective Web Push contact or public key was lost")
	}
	for _, invalid := range []string{"https://example.test/contact?token=go-unexpected", "mailto:go-override@example.test?subject=go-extra", "mailto:https://example.test/contact"} {
		if err := provider.Configure(&pushnotifications.VAPIDConfig{Subject: invalid}); !errors.Is(err, pushnotifications.ErrInvalid) {
			t.Fatal("a contact address with unexpected metadata was accepted")
		}
	}
	if current, err := provider.identity(); err != nil || current.Subject != identity.Subject {
		t.Fatal("an invalid configuration replaced the working key pair")
	}
	config.VAPID.VAPIDKeys = keys
	encoded, err := json.Marshal(config)
	diagnostics := fmt.Sprintf("%v %#v %v %#v", config, config, provider, keys)
	if err != nil || strings.Contains(string(encoded), keys.PrivateKey) || strings.Contains(diagnostics, keys.PrivateKey) {
		t.Fatal("Web Push configuration diagnostics exposed the private signing key")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 3 || definitions[0].Key != "VAPID_PUBLIC_KEY" || definitions[1].Key != "VAPID_PRIVATE_KEY" || definitions[2].Key != "VAPID_EMAIL" {
		t.Fatal("the VAPID credential declarations are incomplete")
	}
}

func TestWebPushEncryptedDeliveryAndGoneSubscription(t *testing.T) {
	generator, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	generated, err := generator.GenerateVAPIDKeys()
	if err != nil || generated.PrivateKey == "" || generated.PublicKey == "" {
		t.Fatal("could not generate fixture VAPID key pair")
	}
	webPushFixture(t, &pushnotifications.VAPIDConfig{Subject: "mailto:fixture@example.com", VAPIDKeys: generated})
}

func TestConfiguredVAPIDKeysSignLocalPush(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_PUSH_CREDENTIALS") != "1" {
		t.Skip("enable optional configured VAPID key verification")
	}
	if os.Getenv("VAPID_PUBLIC_KEY") == "" || os.Getenv("VAPID_PRIVATE_KEY") == "" || os.Getenv("VAPID_EMAIL") == "" {
		t.Skip("configured VAPID keys are unavailable")
	}
	// The configured pair signs only the loopback fixture's audience.
	// No request is sent to any external push subscription.
	webPushFixture(t, nil)
}

func webPushFixture(t *testing.T, config *pushnotifications.VAPIDConfig) {
	t.Helper()
	recipient, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal("could not create fixture P-256 subscription")
	}
	auth := make([]byte, 16)
	if _, err := rand.Read(auth); err != nil {
		t.Fatal("could not create fixture subscription authentication secret")
	}
	var requests atomic.Int32
	public := os.Getenv("VAPID_PUBLIC_KEY")
	if config != nil {
		public = config.PublicKey
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Content-Encoding") != "aes128gcm" ||
			r.Header.Get("TTL") != "0" || r.Header.Get("Urgency") != "high" || r.Header.Get("Topic") != "go-topic" {
			t.Error("push request omitted protocol headers")
		}
		tokenWire, publicWire, found := strings.Cut(strings.TrimPrefix(r.Header.Get("Authorization"), "vapid t="), ", k=")
		if !found || len(tokenWire) == 0 || publicWire == "" {
			t.Error("push request omitted the VAPID authorization signature")
			w.WriteHeader(401)
			return
		}
		provided, err := decode(publicWire)
		configured, configErr := decode(public)
		verification, parseErr := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), provided)
		if err != nil || configErr != nil || parseErr != nil || !bytes.Equal(provided, configured) {
			t.Error("VAPID public signing identity did not match configuration")
			w.WriteHeader(401)
			return
		}
		token, err := jwt.Parse(tokenWire, func(*jwt.Token) (any, error) { return verification, nil },
			jwt.WithValidMethods([]string{"ES256"}), jwt.WithAudience("https://"+r.Host), jwt.WithExpirationRequired())
		if err != nil || !token.Valid {
			t.Error("VAPID signature failed verification for the fixture audience")
			w.WriteHeader(401)
			return
		}
		encrypted, err := io.ReadAll(io.LimitReader(r.Body, 4097))
		if err != nil || len(encrypted) > 4096 || bytes.Contains(encrypted, []byte("go-push")) {
			t.Error("notification body exceeded the encrypted limit or contained plaintext")
			w.WriteHeader(400)
			return
		}
		plaintext, err := decryptRecord(encrypted, recipient, auth)
		var payload pushnotifications.Payload
		if err != nil || json.Unmarshal(plaintext, &payload) != nil || payload.Title != "go-push" || payload.Options == nil ||
			payload.Options.Body != "go-fixture-body" {
			t.Error("push record could not be decrypted as the expected notification")
			w.WriteHeader(400)
			return
		}
		if r.URL.Path == "/go-gone" {
			w.WriteHeader(http.StatusGone)
			return
		}
		w.Header().Set("X-Fixture", "go-accepted")
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	p, err := New(Config{VAPID: config, AllowPrivateTargets: true, Roots: roots})
	if err != nil {
		t.Fatal("web push rejected usable VAPID configuration")
	}
	defer p.client.CloseIdleConnections()
	subscription := pushnotifications.Subscription{Endpoint: server.URL + "/go-accept", Keys: pushnotifications.Keys{
		P256DH: base64.RawURLEncoding.EncodeToString(recipient.PublicKey().Bytes()), Auth: base64.RawURLEncoding.EncodeToString(auth),
	}}
	zero := 0
	settings := &pushnotifications.Options{TTL: &zero, Urgency: pushnotifications.High, Topic: "go-topic"}
	payload := pushnotifications.Payload{Title: "go-push", Options: &pushnotifications.Display{Body: "go-fixture-body"}}
	result, err := p.Send(t.Context(), subscription, payload, settings)
	if err != nil || result.StatusCode != 201 || result.Headers["x-fixture"] != "go-accepted" || p.PublicKey() == "" {
		t.Fatal("encrypted push did not return the acceptance receipt")
	}
	gone := subscription
	gone.Endpoint = server.URL + "/go-gone"
	outcomes := p.SendMany(t.Context(), []pushnotifications.Subscription{subscription, gone}, payload, settings)
	if len(outcomes) != 2 || outcomes[0].Result == nil || outcomes[0].Error != nil || outcomes[1].Result != nil ||
		!pushnotifications.Gone(outcomes[1].Error) {
		t.Fatal("mixed batch lost order or a prunable dead subscription")
	}
	unsafe, err := New(Config{VAPID: config, Roots: roots})
	if err != nil {
		t.Fatal("could not configure public-only push")
	}
	if _, err := unsafe.Send(t.Context(), subscription, payload, settings); err == nil || requests.Load() != 3 {
		t.Fatal("default push delivered to a private fixture")
	}
	bad := *settings
	bad.Topic = "invalid topic"
	if _, err := p.Send(t.Context(), subscription, payload, &bad); !errors.Is(err, pushnotifications.ErrInvalid) || requests.Load() != 3 {
		t.Fatal("malformed notification options reached the transport")
	}
}

func decryptRecord(wire []byte, recipient *ecdh.PrivateKey, auth []byte) ([]byte, error) {
	if len(wire) < 21 || int(wire[20])+21 >= len(wire) {
		return nil, errors.New("invalid encrypted record")
	}
	public := wire[21 : 21+int(wire[20])]
	sender, err := ecdh.P256().NewPublicKey(public)
	if err != nil {
		return nil, err
	}
	shared, err := recipient.ECDH(sender)
	if err != nil {
		return nil, err
	}
	info := "WebPush: info\x00" + string(recipient.PublicKey().Bytes()) + string(public)
	ikm, err := hkdf.Key(sha256.New, shared, auth, info, 32)
	if err != nil {
		return nil, err
	}
	salt := wire[:16]
	key, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	body, err := gcm.Open(nil, nonce, wire[21+int(wire[20]):], nil)
	if err != nil {
		return nil, err
	}
	body = bytes.TrimRight(body, "\x00")
	if len(body) == 0 || body[len(body)-1] != 2 {
		return nil, errors.New("missing final record delimiter")
	}
	return body[:len(body)-1], nil
}
