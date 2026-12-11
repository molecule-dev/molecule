package realtime_test

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
)

type rejectedProvider struct{ realtime.Provider }

func (rejectedProvider) OnJoinRequest(realtime.JoinGuard) { panic("go-fixture refusal") }

func TestRealtimeProviderSetupAndRetry(t *testing.T) {
	registry := new(bond.Registry)
	service := realtime.New(registry)
	if err := service.Broadcast(t.Context(), "go-private", "go-event", "go-data"); !errors.Is(err, realtime.ErrProvider) {
		t.Fatal("no provider configuration did not return a typed error")
	}
	var connected, disconnected int
	if service.OnConnection(func(string) { connected++ }) != nil ||
		service.OnJoinRequest(func(_ context.Context, request realtime.JoinRequest) (bool, error) {
			return request.Subject == "go-authorized", nil
		}) != nil {
		t.Fatal("could not stage connection and access policies")
	}
	first, err := realtimehub.New(realtimehub.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = first.Close() })
	if err := service.SetProvider(rejectedProvider{first}); err == nil || service.HasProvider() {
		t.Fatal("provider that could not enforce a staged guard became active")
	}
	second, err := realtimehub.New(realtimehub.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = second.Close() })
	registry.Configure(bond.Config{Observe: func(event bond.Event) {
		if event.Category == realtime.Category && event.Operation == bond.Bonded {
			if err := service.OnDisconnection(func(string, string) { disconnected++ }); err != nil {
				t.Error("could not register diagnostics during provider publication")
			}
		}
	}})
	if err := service.SetProvider(second); err != nil || !service.HasProvider() {
		t.Fatal("staged registration could not be retried with a healthy provider")
	}
	client, stream, err := second.Connect("go-unauthorized", nil, nil)
	if err != nil || connected != 1 {
		t.Fatal("failed publication discarded the staged connection handler")
	}
	if err := second.ProtocolJoin(t.Context(), client, "go-private"); err != nil {
		t.Fatal(err)
	}
	select {
	case response := <-stream:
		if response.Event != realtime.DeniedEvent {
			t.Fatal("retried startup published the provider before its guard was attached")
		}
	default:
		t.Fatal("transport did not send the expected denial")
	}
	second.Disconnect(client, "go-fixture")
	if disconnected != 1 {
		t.Fatal("late diagnostics did not subscribe to the active provider")
	}
}

func TestRealtimeRoomPoliciesSurviveTransportReplacement(t *testing.T) {
	service := realtime.New(nil)
	newTransport := func() *realtimehub.Hub {
		t.Helper()
		hub, err := realtimehub.New(realtimehub.Config{AllowUnrestrictedJoins: true})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = hub.Close() })
		if err := service.SetProvider(hub); err != nil {
			t.Fatal(err)
		}
		return hub
	}
	const protected = "go-private:conversation"
	first := newTransport()
	client, events, err := first.Connect("go-outsider", nil, nil)
	if err != nil || first.ProtocolJoin(t.Context(), client, protected) != nil || (<-events).Event != realtime.JoinedEvent {
		t.Fatal("could not establish the pre-policy room membership")
	}
	if err := service.OnRoomJoinRequest("go-private:", func(_ context.Context, request realtime.JoinRequest) (bool, error) {
		return request.Subject == "go-owner", nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(first.Presence(protected)) != 0 {
		t.Fatal("adding a namespace policy kept preexisting room memberships")
	}
	for _, hub := range []*realtimehub.Hub{first, newTransport()} {
		for _, check := range []struct{ subject, room, event string }{
			{"go-outsider", protected, realtime.DeniedEvent},
			{"go-owner", protected, realtime.JoinedEvent},
			{"go-outsider", "go-open", realtime.JoinedEvent},
		} {
			id, stream, err := hub.Connect(check.subject, nil, nil)
			if err != nil || hub.ProtocolJoin(t.Context(), id, check.room) != nil {
				t.Fatal("could not join the test room")
			}
			select {
			case result := <-stream:
				if result.Event != check.event {
					t.Fatal("the transport changed a matching or unrelated join policy")
				}
			default:
				t.Fatal("transport did not report the join decision")
			}
		}
	}
}
