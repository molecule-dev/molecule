package analytics

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type capturedProvider struct {
	events chan Event
	user   User
	page   PageView
	group  string
}

func (p *capturedProvider) Identify(_ context.Context, user User) error {
	p.user = user
	return nil
}

func (p *capturedProvider) Track(ctx context.Context, event Event) error {
	select {
	case p.events <- event:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *capturedProvider) Page(_ context.Context, page PageView) error {
	p.page = page
	return nil
}

func (p *capturedProvider) Group(_ context.Context, group string, _ Properties) error {
	p.group = group
	return nil
}

type fixtureFailure struct{}

func (fixtureFailure) Error() string { return "go-private-message" }

func TestOptionalAnalyticsBondProxy(t *testing.T) {
	ctx := t.Context()
	registry := new(bond.Registry)
	proxy := NewBondProxy(registry)
	if proxy.Identify(ctx, User{}) != nil || proxy.Track(ctx, Event{}) != nil || proxy.Page(ctx, PageView{}) != nil {
		t.Fatal("optional analytics did not fall back to no-op")
	}
	first := &capturedProvider{events: make(chan Event, 1)}
	second := &capturedProvider{events: make(chan Event, 1)}
	if SetProvider(registry, first) != nil || proxy.Identify(ctx, User{UserID: "go-first"}) != nil || first.user.UserID != "go-first" {
		t.Fatal("analytics proxy did not see the first provider registered after construction")
	}
	if SetProvider(registry, second) != nil || proxy.Page(ctx, PageView{Name: "go-page"}) != nil || second.page.Name != "go-page" ||
		proxy.Track(ctx, Event{Name: "go-event"}) != nil || len(first.events) != 0 {
		t.Fatal("analytics proxy did not direct telemetry to the active provider")
	}
	select {
	case event := <-second.events:
		if event.Name != "go-event" {
			t.Fatal("analytics proxy changed the submitted event")
		}
	default:
		t.Fatal("analytics proxy did not send the event")
	}
	if SetProvider(registry, proxy) != nil || proxy.Track(ctx, Event{}) != nil {
		t.Fatal("an accidentally installed proxy recursed")
	}
}

func TestScopedAnalyticsContract(t *testing.T) {
	registry := new(bond.Registry)
	if err := Track(t.Context(), registry, Event{}); !errors.Is(err, ErrUnbonded) {
		t.Fatal("unbound application did not return its configuration error")
	}
	provider := &capturedProvider{events: make(chan Event, 4)}
	if err := SetProvider(registry, provider); err != nil || !HasProvider(registry) || HasProvider(new(bond.Registry)) {
		t.Fatal("analytics provider did not register in just one application")
	}
	if err := Identify(t.Context(), registry, User{UserID: "go-account"}); err != nil || provider.user.UserID != "go-account" {
		t.Fatal("identify did not retain the intended account")
	}
	if err := Page(t.Context(), registry, PageView{Path: "/go-path"}); err != nil || provider.page.Path != "/go-path" {
		t.Fatal("page did not retain the intended path")
	}
	if err := GroupForApp(t.Context(), registry, "go-team", nil); err != nil || provider.group != "go-team" {
		t.Fatal("group did not retain the intended group identifier")
	}
	if err := FlushForApp(t.Context(), registry); err != nil {
		t.Fatal("a provider's optional flush did not fall back to a no-op")
	}
	if err := ResetForApp(t.Context(), registry); err != nil {
		t.Fatal("a provider's optional reset did not fall back to a no-op")
	}
	if err := Track(t.Context(), registry, Event{Name: "go-normal-event"}); err != nil || (<-provider.events).Name != "go-normal-event" {
		t.Fatal("analytics track did not reach the application's provider")
	}
	failure := BondFailure{Bond: "go-email-fixture", Operation: "send", Cause: fixtureFailure{}, Detail: "HTTP 503",
		Message: strings.Repeat("a", maxFailureTextUnits+1)}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	TrackBondFailure(ctx, registry, failure)
	select {
	case event := <-provider.events:
		if event.Name != "bond.failure" || event.Properties["bond"] != failure.Bond || event.Properties["operation"] != "send" ||
			event.Properties["errorName"] != "fixtureFailure" || event.Properties["detail"] != "HTTP 503" ||
			event.Properties["message"] != strings.Repeat("a", maxFailureTextUnits) {
			t.Fatal("failure telemetry lost its class or included more than its bounded public data")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("failure telemetry did not outlive the failed request")
	}
	state, ok := bond.Get[*failureThrottle](registry, failureCategory)
	if !ok || state.allow(failureClass{failure.Bond, failure.Operation, "fixtureFailure"}, time.Now()) {
		t.Fatal("repeated failure class bypassed its throttle")
	}
	ResetBondFailureThrottleForTests(registry)
	if !state.allow(failureClass{failure.Bond, failure.Operation, "fixtureFailure"}, time.Now()) {
		t.Fatal("reset did not clear the application's throttle")
	}
}

func TestBondFailureThrottleWindowAndCapacity(t *testing.T) {
	state := &failureThrottle{recent: make(map[failureClass]time.Time)}
	start := time.Date(2026, 12, 7, 16, 0, 0, 0, time.UTC)
	first := failureClass{"go-bond-oldest", "send", "Error"}
	if !state.allow(first, start) || state.allow(first, start.Add(failureInterval-time.Millisecond)) {
		t.Fatal("throttle did not suppress a repeat within thirty seconds")
	}
	if !state.allow(first, start.Add(failureInterval)) {
		t.Fatal("throttle did not permit a repeat at thirty seconds")
	}
	for index := range maxFailureClasses {
		class := failureClass{fmt.Sprintf("go-bond-%d", index), "send", "Error"}
		if !state.allow(class, start.Add(failureInterval+time.Duration(index+1)*time.Millisecond)) {
			t.Fatal("throttle rejected a distinct failure class")
		}
	}
	if len(state.recent) != maxFailureClasses {
		t.Fatal("failure throttle retained more signatures than its configured capacity")
	}
	if _, exists := state.recent[first]; exists {
		t.Fatal("failure throttle did not evict its oldest class")
	}
}
