package livekit_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/videorooms/livekit"
	"github.com/molecule-dev/molecule/go/core/videorooms"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestLiveKitTwirpContract(t *testing.T) {
	const api = "go-issuer"
	key := strings.Repeat("w", 40)
	now := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	expires, capacity, recording := now.Add(15*time.Minute), 5, true
	parse := func(raw string) jwt.MapClaims {
		t.Helper()
		token, err := jwt.Parse(raw, func(*jwt.Token) (any, error) { return []byte(key), nil },
			jwt.WithValidMethods([]string{"HS256"}), jwt.WithIssuer(api), jwt.WithTimeFunc(func() time.Time { return now }))
		if err != nil || !token.Valid {
			t.Error("LiveKit token did not validate with its fixture issuer and expiry")
			return jwt.MapClaims{}
		}
		return token.Claims.(jwt.MapClaims)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims := parse(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		permissions, _ := claims["video"].(map[string]any)
		if r.Method != "POST" || permissions["roomJoin"] != nil || claims["sub"] != nil || claims["exp"] != float64(now.Add(time.Minute).Unix()) {
			t.Error("administrative authorization scope or time limit changed")
		}
		switch r.URL.Path {
		case "/twirp/livekit.RoomService/CreateRoom":
			var input struct {
				Name     string
				Empty    int `json:"empty_timeout"`
				Capacity int `json:"max_participants"`
				Egress   map[string]any
			}
			if permissions["roomCreate"] != true || json.NewDecoder(r.Body).Decode(&input) != nil || input.Name != "go-room" ||
				input.Empty != 900 || input.Capacity != 5 || input.Egress["room"] == nil {
				t.Error("room provisioning did not carry bounded settings and explicit egress")
			}
			_, _ = w.Write([]byte(`{"name":"go-room","max_participants":5,"active_recording":false}`))
		case "/twirp/livekit.RoomService/ListRooms":
			if permissions["roomList"] != true || permissions["roomCreate"] != nil {
				t.Error("list request carried incorrect room privileges")
			}
			_, _ = w.Write([]byte(`{"rooms":[{"name":"go-room","maxParticipants":5,"activeRecording":false}]}`))
		case "/twirp/livekit.RoomService/DeleteRoom":
			if permissions["roomCreate"] != true {
				t.Error("delete request lacked room management privileges")
			}
			w.WriteHeader(404)
		case "/twirp/livekit.Egress/ListEgress":
			if permissions["roomRecord"] != true || permissions["roomCreate"] != nil {
				t.Error("recording list carried incorrect privileges")
			}
			_, _ = w.Write([]byte(`{"items":[{"egress_id":"go-file","room_name":"go-room","status":"EGRESS_COMPLETE","started_at":"1760000000000000000","file_results":[{"duration":"3200000000","location":"https://go.invalid/go-file"}]},{"egressId":"go-other","roomName":"go-foreign"}]}`))
		default:
			t.Error("LiveKit provider requested an unexpected endpoint")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	config := livekit.Config{Host: server.URL, APIKey: api, APISecret: key, Clock: func() time.Time { return now }}
	provider, err := livekit.New(config)
	if err != nil {
		t.Fatal("could not initialize LiveKit protocol fixture")
	}
	if _, err := provider.CreateRoom(t.Context(), videorooms.CreateOptions{Privacy: videorooms.Public}); !errors.Is(err, livekit.ErrPublic) {
		t.Fatal("token-gated rooms were declared public")
	}
	if _, err := provider.CreateRoom(t.Context(), videorooms.CreateOptions{Recording: &recording}); !errors.Is(err, livekit.ErrRecording) {
		t.Fatal("room claimed recording without a configured destination")
	}
	config.RecordingEgress = func(_ context.Context, room string) (json.RawMessage, error) {
		if room != "go-room" {
			t.Error("egress factory was scoped to the wrong room")
		}
		return json.RawMessage(`{"room":{"file_outputs":[{"filepath":"go-fixture.mp4"}]}}`), nil
	}
	provider, err = livekit.New(config)
	if err != nil {
		t.Fatal("could not initialize LiveKit recording fixture")
	}
	room, err := provider.CreateRoom(t.Context(), videorooms.CreateOptions{Name: "go-room", ExpiresAt: &expires, MaxParticipants: &capacity, Recording: &recording})
	if err != nil || room.Name != "go-room" || !strings.HasPrefix(room.URL, "ws://") || room.Privacy != videorooms.Private || room.Recording == nil || !*room.Recording || room.Token == "" {
		t.Fatal("LiveKit normalized created room lost privacy, recording or owner token")
	}
	owner := parse(room.Token)
	grant, _ := owner["video"].(map[string]any)
	if grant["room"] != "go-room" || grant["roomJoin"] != true || grant["roomAdmin"] != true || grant["canUpdateOwnMetadata"] != true || grant["roomList"] != nil || owner["exp"] != float64(expires.Unix()) {
		t.Fatal("owner join token had incorrect scope or expiration")
	}
	member, err := provider.CreateMeetingToken(t.Context(), "go-room", videorooms.TokenOptions{UserName: "go-member"})
	if err != nil {
		t.Fatal("member token could not be issued")
	}
	memberClaims := parse(member)
	memberGrant, _ := memberClaims["video"].(map[string]any)
	if memberClaims["sub"] != "go-member" || memberGrant["canSubscribe"] != true || memberGrant["roomAdmin"] != nil {
		t.Fatal("member token could not join or allowed room administration")
	}
	if _, err := provider.GetRoom(t.Context(), "go-other"); !errors.Is(err, videorooms.ErrNotFound) {
		t.Fatal("LiveKit lookup selected a different room")
	}
	if err := provider.DeleteRoom(t.Context(), "go-missing"); err != nil {
		t.Fatal("LiveKit missing room cleanup was not idempotent")
	}
	files, err := provider.ListRecordings(t.Context(), "go-room")
	if err != nil || len(files) != 1 || files[0].ID != "go-file" || files[0].Status != videorooms.Ready || files[0].Duration == nil || *files[0].Duration != 3.2 {
		t.Fatal("LiveKit recording response lost scope or nanosecond duration conversion")
	}
}

func TestLiveKitSandboxLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_VIDEO_VENDOR") != "1" || os.Getenv("LIVEKIT_API_KEY") == "" || os.Getenv("LIVEKIT_API_SECRET") == "" || os.Getenv("LIVEKIT_URL") == "" {
		t.Skip("LiveKit sandbox verification is opt-in")
	}
	p, err := livekit.New(livekit.Config{})
	if err != nil {
		t.Fatal("LiveKit configured provider could not initialize")
	}
	name := "go-" + uuid.New()
	expires, capacity := time.Now().Add(2*time.Minute), 2
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := p.DeleteRoom(ctx, name); err != nil {
			t.Error("LiveKit isolated room cleanup was not confirmed")
		}
	})
	room, err := p.CreateRoom(t.Context(), videorooms.CreateOptions{Name: name, Privacy: videorooms.Private, ExpiresAt: &expires, MaxParticipants: &capacity})
	if err != nil || room.Name != name || room.Token == "" || room.Privacy != videorooms.Private {
		t.Fatalf("LiveKit isolated room or token creation failed: %v", err)
	}
	if got, err := p.GetRoom(t.Context(), name); err != nil || got.Name != name {
		t.Fatalf("LiveKit could not reload the isolated room: %v", err)
	}
	if files, err := p.ListRecordings(t.Context(), name); err != nil || len(files) != 0 {
		t.Fatalf("LiveKit isolated recording listing failed: %v", err)
	}
	if err := p.DeleteRoom(t.Context(), name); err != nil {
		t.Fatalf("LiveKit could not delete the isolated room: %v", err)
	}
	if _, err := p.GetRoom(t.Context(), name); !errors.Is(err, videorooms.ErrNotFound) {
		t.Fatal("LiveKit isolated room stayed visible after removal")
	}
}
