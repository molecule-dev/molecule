package notifications_test

import (
	"context"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/notifications"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type channel struct {
	name string
	send func(context.Context, notifications.Notification) notifications.Result
}

func (p channel) Name() string { return p.name }
func (p channel) Send(ctx context.Context, notice notifications.Notification) notifications.Result {
	return p.send(ctx, notice)
}

func TestNamedNotificationProviderContract(t *testing.T) {
	var registry, unrelated bond.Registry
	if rows, err := notifications.GetAllProviders(&registry); err != nil || len(rows) != 0 || notifications.HasProvider(&registry) {
		t.Fatalf("unconfigured notification registry returned channels: %v", err)
	}
	if _, found := notifications.GetProvider(nil, "go-missing"); found {
		t.Fatal("missing channel was reported present")
	}
	release, started := make(chan struct{}), make(chan struct{})
	slow := channel{name: "go-slow", send: func(ctx context.Context, notice notifications.Notification) notifications.Result {
		select {
		case <-ctx.Done():
			return notifications.Result{}
		case <-release:
		}
		return notifications.Result{Success: notice.Subject == "go-fixture" && notice.Metadata["go-namespace"] == "go-original"}
	}}
	fast := channel{name: "go-fast", send: func(_ context.Context, notice notifications.Notification) notifications.Result {
		notice.Metadata["go-namespace"] = "go-local-mutation"
		close(started)
		panic("go-synthetic-channel-panic")
	}}
	if err := notifications.SetProvider(&registry, "go-slow", slow); err != nil {
		t.Fatal(err)
	}
	if err := notifications.SetProvider(&registry, "go-fast", fast); err != nil {
		t.Fatal(err)
	}
	if !notifications.HasProvider(&registry) || notifications.HasProvider(&unrelated) {
		t.Fatal("named notification channels leaked into another application's registry")
	}
	providers, err := notifications.GetAllProviders(&registry)
	if err != nil || len(providers) != 2 {
		t.Fatalf("could not read the notification provider snapshot: %v", err)
	}
	delete(providers, "go-slow")
	if provider, found := notifications.GetProvider(&registry, "go-slow"); !found || provider.Name() != slow.Name() {
		t.Fatal("notification snapshot modified the live registry")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	type outcome struct {
		results []notifications.Result
		err     error
	}
	done := make(chan outcome, 1)
	go func() {
		results, err := notifications.NotifyAll(ctx, &registry, notifications.Notification{
			Subject: "go-fixture", Metadata: map[string]any{"go-namespace": "go-original"},
		}, nil)
		done <- outcome{results, err}
	}()
	select {
	case <-started:
		close(release)
	case <-ctx.Done():
		t.Fatal("notification handler waited for a slower channel before starting the next one")
	}
	select {
	case result := <-done:
		if result.err != nil || len(result.results) != 2 {
			t.Fatalf("notification fan-out did not return both outcomes: %v", result.err)
		}
		first, second := result.results[0], result.results[1]
		if first.Channel != "go-slow" || !first.Success || second.Channel != "go-fast" || second.Success ||
			second.Error != "Notification channel failed." || first.SentAt == "" || first.SentAt != second.SentAt {
			t.Fatal("notification fan-out lost ordering, isolation, or failure handling")
		}
	case <-ctx.Done():
		t.Fatal("notification fan-out did not complete")
	}
}
