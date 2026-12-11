package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	hostedpush "github.com/molecule-dev/molecule/go/bonds/pushnotifications/molecule"
	"github.com/molecule-dev/molecule/go/bonds/pushnotifications/webpush"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestDevicePushPublicKey(t *testing.T) {
	t.Setenv("VAPID_PUBLIC_KEY", "")
	empty, err := webpush.New(webpush.Config{})
	if err != nil {
		t.Fatal("could not configure test Web Push provider")
	}
	keys, err := empty.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal("could not generate test VAPID keys")
	}
	local, err := webpush.New(webpush.Config{VAPID: &pushnotifications.VAPIDConfig{
		Subject: "mailto:go-push@example.test", VAPIDKeys: keys,
	}})
	if err != nil {
		t.Fatal("could not configure local Web Push test key")
	}
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-device-push.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite database")
	}
	application, err := New(t.Context(), Config{Database: pool, JWTSecret: strings.Repeat("x", 40),
		Resources: []Resource{ResourceUser, ResourceDevice}, PushNotifications: local})
	if err != nil {
		pool.Close()
		t.Fatal("could not initialize the device push route")
	}
	t.Cleanup(func() { application.Close() })
	check := func(want int) {
		t.Helper()
		response := httptest.NewRecorder()
		application.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/devices/push/public-key", nil))
		if response.Code != want {
			t.Fatalf("public key route returned HTTP %d, want %d", response.Code, want)
		}
		var body map[string]string
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal("public key route did not return an object")
		}
		if want == http.StatusOK && (len(body) != 1 || body["publicKey"] != keys.PublicKey) {
			t.Fatal("public key success response differed from the contract")
		}
		if want == http.StatusServiceUnavailable && (len(body) != 2 || body["errorKey"] != "device.error.pushNotConfigured") {
			t.Fatal("public key failure response differed from the contract")
		}
	}
	check(http.StatusOK)
	if err := bond.Replace(application.Registry(), pushnotifications.Category, empty); err != nil {
		t.Fatal(err)
	}
	check(http.StatusServiceUnavailable)
	var requests atomic.Int32
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/push/vapid-key" || r.Header.Get("Authorization") != "Bearer go-push-fixture" {
			t.Error("unexpected hosted push route")
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if requests.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"publicKey": keys.PublicKey})
	}))
	t.Cleanup(fixture.Close)
	hosted, err := hostedpush.New(hostedpush.Config{APIKey: "go-push-fixture", ServicesURL: fixture.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal("could not configure hosted push fixture")
	}
	if err := bond.Replace(application.Registry(), pushnotifications.Category, hosted); err != nil {
		t.Fatal(err)
	}
	check(http.StatusServiceUnavailable)
	check(http.StatusOK)
	check(http.StatusOK)
	if requests.Load() != 2 {
		t.Fatal("hosted push public key was fetched again after it was available")
	}
}
