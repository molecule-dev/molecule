package mixpanel

import (
	"context"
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
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestMixpanelScopedCredentialsAndProfileActions(t *testing.T) {
	const token = "go-mixpanel-profile-fixture-key"
	var redirected atomic.Int32
	outside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer outside.Close()
	type operation struct {
		path string
		body map[string]any
	}
	received := make(chan operation, 6)
	approved := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload []map[string]any
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&payload) != nil || len(payload) != 1 {
			t.Error("the approved Mixpanel receiver did not receive one JSON event")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if payload[0]["event"] == "go-redirect" {
			http.Redirect(w, r, outside.URL, http.StatusTemporaryRedirect)
			return
		}
		if payload[0]["event"] == "go-rejected" {
			_, _ = io.WriteString(w, `{"status":0,"error":"`+token+`"}`)
			return
		}
		received <- operation{path: r.URL.Path, body: payload[0]}
		_, _ = io.WriteString(w, `{"status":1}`)
	}))
	defer approved.Close()
	t.Setenv("MIXPANEL_TOKEN", token)
	t.Setenv("MIXPANEL_HOST", approved.URL+"/")
	if _, err := NewClient(Config{Endpoint: outside.URL}); err == nil || redirected.Load() != 0 {
		t.Fatal("an unrelated Mixpanel receiver could claim the ambient token")
	}
	client, err := NewClient(Config{})
	if err != nil {
		t.Fatal(err)
	}
	traits := analytics.Properties{"go-trait": "go-value", "ip": "", "$ignore_time": true}
	ctx := t.Context()
	for _, send := range []func() error{
		func() error { return client.SetPerson(ctx, "go-person", traits) },
		func() error { return client.SetGroup(ctx, "company", "go-group", traits) },
		func() error { return client.DeletePerson(ctx, "go-person") },
		func() error { return client.DeleteGroup(ctx, "company", "go-group") },
		func() error { return client.Alias(ctx, "go-person", "go-alias") },
	} {
		if err := send(); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{"/engage", "/groups"} {
		value := <-received
		set, valid := value.body["$set"].(map[string]any)
		if value.path != path || value.body["$token"] != token || value.body["$ip"] != "" || value.body["$ignore_time"] != true ||
			!valid || len(set) != 1 || set["go-trait"] != "go-value" || len(traits) != 3 {
			t.Fatal("Mixpanel profile modifiers or caller-owned properties changed")
		}
	}
	person, group, alias := <-received, <-received, <-received
	if person.path != "/engage" || person.body["$distinct_id"] != "go-person" || person.body["$delete"] != "" ||
		group.path != "/groups" || group.body["$group_id"] != "go-group" || group.body["$delete"] != "" {
		t.Fatal("a Mixpanel cleanup operation was not scoped to its profile")
	}
	properties, ok := alias.body["properties"].(map[string]any)
	if alias.path != "/track" || alias.body["event"] != "$create_alias" || !ok || properties["distinct_id"] != "go-person" || properties["alias"] != "go-alias" {
		t.Fatal("Mixpanel alias semantics changed")
	}
	err = client.Track(ctx, analytics.Event{Name: "go-redirect", UserID: "go-person"})
	var failure *vendorwire.Failure
	if !errors.As(err, &failure) || failure.Status != http.StatusTemporaryRedirect || redirected.Load() != 0 {
		t.Fatal("Mixpanel allowed a credential-bearing POST to follow a redirect")
	}
	if err := client.Track(ctx, analytics.Event{Name: "go-rejected"}); !errors.Is(err, ErrRejected) || strings.Contains(err.Error(), token) {
		t.Fatal("Mixpanel did not distinguish an upstream rejection without disclosing its body")
	}
	config := Config{Token: token, Endpoint: approved.URL}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), token) || strings.Contains(fmt.Sprintf("%v %#v %#v", config, config, client), token) {
		t.Fatal("Mixpanel configuration formatting exposed the project token")
	}
}

func TestMixpanelProfilesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_ANALYTICS_VENDOR") != "1" || os.Getenv("MIXPANEL_TOKEN") == "" {
		t.Skip("live sandbox analytics fixtures require explicit opt-in and a configured project token")
	}
	provider, err := NewClient(Config{})
	if err != nil {
		t.Fatal("Mixpanel live profile configuration is invalid")
	}
	scope := fmt.Sprintf("go-analytics-profile-%d", time.Now().UnixNano())
	traits := analytics.Properties{"go-purpose": "go-runtime-contract", "$ignore_time": true}
	t.Run("person", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		t.Cleanup(func() {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(t.Context()), 15*time.Second)
			defer cancel()
			if err := provider.DeletePerson(cleanup, scope); err != nil {
				t.Fatalf("Mixpanel could not remove its isolated person fixture: %v", err)
			}
		})
		if err := provider.Identify(ctx, analytics.User{UserID: scope, Name: "go-runtime-fixture", Traits: traits}); err != nil {
			t.Fatalf("Mixpanel did not acknowledge the isolated person profile: %v", err)
		}
	})
	t.Run("group", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		t.Cleanup(func() {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(t.Context()), 15*time.Second)
			defer cancel()
			if err := provider.DeleteGroup(cleanup, provider.groupType, scope); err != nil {
				t.Fatalf("Mixpanel could not remove its isolated group fixture: %v", err)
			}
		})
		if err := provider.Group(ctx, scope, traits); err != nil {
			t.Fatalf("Mixpanel did not acknowledge the isolated group profile: %v", err)
		}
	})
}
