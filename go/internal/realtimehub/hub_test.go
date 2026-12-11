package realtimehub

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

func TestRoomQueueAndDefaultJoinPolicy(t *testing.T) {
	hub, err := New(Config{MaxClients: 1, QueueSize: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	client, frames, err := hub.Connect("go-owner", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := hub.Connect("go-other", nil, nil); !errors.Is(err, realtime.ErrCapacity) {
		t.Fatal("transport exceeded the configured connection cap")
	}
	if err := hub.ProtocolJoin(t.Context(), client, "go-private"); err != nil || (<-frames).Event != realtime.DeniedEvent {
		t.Fatal("unconfigured application accepted a private protocol join")
	}
	if err := hub.SendTo(t.Context(), client, "go-first", "go-event"); err != nil {
		t.Fatal("transport did not enqueue a valid event")
	}
	if err := hub.SendTo(t.Context(), client, "go-overflow", "go-event"); !errors.Is(err, realtime.ErrBackpressure) {
		t.Fatal("a stalled transport did not enforce its delivery queue bound")
	}
	if got := <-frames; got.Event != "go-first" {
		t.Fatal("queue overflow discarded an already accepted message")
	}
	if err := hub.SendTo(t.Context(), client, "go-injected\ndata:forged", "go-event"); !errors.Is(err, realtime.ErrInvalid) {
		t.Fatal("untrusted newline could be encoded into an event name")
	}
}

func TestRoomJoinWithoutGuardsRequiresExplicitOptIn(t *testing.T) {
	hub, err := New(Config{AllowUnrestrictedJoins: true})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	client, frames, err := hub.Connect("go-owner", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := hub.ProtocolJoin(t.Context(), client, "go-open-room"); err != nil {
		t.Fatal(err)
	}
	if first := <-frames; first.Event != realtime.JoinedEvent {
		t.Fatal("explicitly unrestricted joins did not admit a client")
	}
	if presence, err := hub.LookupPresence("go-open-room"); err != nil || len(presence) != 1 || presence[0].ClientID != client {
		t.Fatal("the unrestricted join did not retain the client's presence")
	}
}

func TestGuardDisconnectDuringJoin(t *testing.T) {
	hub, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	start, wake := make(chan struct{}), make(chan struct{})
	hub.OnJoinRequest(func(_ context.Context, _ realtime.JoinRequest) (bool, error) {
		close(start)
		<-wake
		return true, nil
	})
	id, _, err := hub.Connect("go-owner", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- hub.ProtocolJoin(t.Context(), id, "go-private-room") }()
	<-start
	hub.Disconnect(id, "fixture disconnected")
	close(wake)
	if err := <-done; !errors.Is(err, realtime.ErrUnknownClient) || len(hub.Presence("go-private-room")) > 0 {
		t.Fatal("disconnect during a pending join left unauthorized room presence")
	}
}
