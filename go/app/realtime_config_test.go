package app

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/realtimehub"
)

func TestAppRealtimeStartupGuards(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-realtime-app.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated app SQLite database")
	}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{},
		RealtimeSetup: func(service *realtime.Service) error {
			return service.OnJoinRequest(func(_ context.Context, request realtime.JoinRequest) (bool, error) {
				return request.Subject == "go-owner", nil
			})
		}})
	service := fixture.runtime.Realtime()
	if service.HasProvider() {
		t.Fatal("late transport setup unexpectedly started an unconfigured provider")
	}
	transport, err := realtimehub.New(realtimehub.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = transport.Close() })
	if err := service.SetProvider(transport); err != nil || !service.HasProvider() {
		t.Fatal("the app did not bind the late transport")
	}
	for subject, expected := range map[string]string{"go-owner": realtime.JoinedEvent, "go-outsider": realtime.DeniedEvent} {
		id, frames, err := transport.Connect(subject, nil, nil)
		if err != nil || transport.ProtocolJoin(t.Context(), id, "go-app-room") != nil {
			t.Fatal("could not exercise the app's realtime guard")
		}
		select {
		case response := <-frames:
			if response.Event != expected {
				t.Fatal("the startup guard did not authorize the room correctly")
			}
		default:
			t.Fatal("the app's transport did not deliver its join decision")
		}
	}
}
