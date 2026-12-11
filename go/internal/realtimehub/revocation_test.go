package realtimehub

import (
	"context"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

func TestConcurrentRevocationRejectsStaleJoin(t *testing.T) {
	hub, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = hub.Close() })
	started, resume := make(chan struct{}), make(chan struct{})
	hub.OnJoinRequest(func(ctx context.Context, request realtime.JoinRequest) (bool, error) {
		if request.Subject != "go-guest" {
			t.Error("join did not carry its authenticated transport subject")
		}
		close(started)
		select {
		case <-resume:
			return true, nil
		case <-ctx.Done():
			return false, ctx.Err()
		}
	})
	client, frames, err := hub.Connect("go-guest", map[string]string{"subject": "go-forged"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	go func() { result <- hub.ProtocolJoin(t.Context(), client, "go-revoked-room") }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("join check did not start")
	}
	hub.RevokeRoomSubject("go-revoked-room", "go-guest")
	close(resume)
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if frame := <-frames; frame.Event != realtime.DeniedEvent {
		t.Fatalf("stale check allowed the revoked client to join, %s", frame.Event)
	}
	if presence := hub.Presence("go-revoked-room"); len(presence) != 0 {
		t.Fatal("stale membership remained active")
	}
}
