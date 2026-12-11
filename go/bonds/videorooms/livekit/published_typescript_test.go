package livekit_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/videorooms/livekit"
	"github.com/molecule-dev/molecule/go/core/videorooms"
)

func TestLiveKitMatchesPublishedServerSDK(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_LIVEKIT_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_LIVEKIT_NODE_DIR to the pinned npm fixture")
	}
	const issuer = "go-livekit-fixture-issuer"
	const room = "go-livekit-fixture"
	key := strings.Repeat("j", 40)
	now := time.Now().UTC().Truncate(time.Second)
	expires := now.Add(4 * time.Minute)
	var calls []string
	var mu sync.Mutex
	parse := func(value string) jwt.MapClaims {
		t.Helper()
		token, err := jwt.Parse(value, func(*jwt.Token) (any, error) { return []byte(key), nil },
			jwt.WithValidMethods([]string{"HS256"}), jwt.WithIssuer(issuer))
		if err != nil || !token.Valid {
			t.Error("LiveKit fixture token did not verify with the expected issuer")
			return nil
		}
		return token.Claims.(jwt.MapClaims)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		claims := parse(strings.TrimPrefix(request.Header.Get("Authorization"), "Bearer "))
		permissions, _ := claims["video"].(map[string]any)
		if request.Method != http.MethodPost || permissions["roomJoin"] == true {
			t.Error("LiveKit administrative request used a join grant or wrong method")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var body map[string]any
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Errorf("LiveKit request JSON: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		calls = append(calls, request.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/twirp/livekit.RoomService/CreateRoom":
			size, ok := body["max_participants"].(float64)
			if !ok {
				size, _ = body["maxParticipants"].(float64)
			}
			if permissions["roomCreate"] != true || body["name"] != room || size != 4 {
				t.Error("LiveKit did not create the named bounded room with a management grant")
			}
			_, _ = w.Write([]byte(`{"name":"go-livekit-fixture","maxParticipants":4,"activeRecording":false}`))
		case "/twirp/livekit.RoomService/ListRooms":
			if permissions["roomList"] != true || permissions["roomCreate"] == true || !reflect.DeepEqual(body["names"], []any{room}) {
				t.Error("LiveKit room lookup escaped its named list and token scope")
			}
			_, _ = w.Write([]byte(`{"rooms":[{"name":"go-other-room"},{"name":"go-livekit-fixture","maxParticipants":4,"activeRecording":false}]}`))
		case "/twirp/livekit.Egress/ListEgress":
			if permissions["roomRecord"] != true || permissions["roomCreate"] == true || (body["room_name"] != room && body["roomName"] != room) {
				t.Error("LiveKit recording lookup escaped its names or grant")
			}
			_, _ = w.Write([]byte(`{"items":[{"egressId":"go-recorded-fixture","roomName":"go-livekit-fixture","status":"EGRESS_COMPLETE","startedAt":"1760000000000000000","fileResults":[{"duration":"3200000000","location":"https://example.test/go-file"}]}]}`))
		case "/twirp/livekit.RoomService/DeleteRoom":
			if permissions["roomCreate"] != true || body["room"] != room {
				t.Error("LiveKit deletion escaped the named room")
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":"not_found","msg":"fixture room not found"}`))
		default:
			t.Errorf("unexpected LiveKit endpoint: %s", request.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := livekit.New(livekit.Config{Host: server.URL, APIKey: issuer, APISecret: key, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	capacity := 4
	created, err := provider.CreateRoom(ctx, videorooms.CreateOptions{Name: room, MaxParticipants: &capacity, ExpiresAt: &expires})
	if err != nil {
		t.Fatal(err)
	}
	got, err := provider.GetRoom(ctx, room)
	if err != nil {
		t.Fatal(err)
	}
	files, err := provider.ListRecordings(ctx, room)
	if err != nil {
		t.Fatal(err)
	}
	member, err := provider.CreateMeetingToken(ctx, room, videorooms.TokenOptions{UserName: "go-livekit-member", ExpiresAt: &expires})
	if err != nil {
		t.Fatal(err)
	}
	if err := provider.DeleteRoom(ctx, room); err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedLiveKitScript, server.URL, issuer, key, expires.Format(time.RFC3339))
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("published LiveKit reference failed: %v\n%s", err, output)
	}
	var expected struct {
		Created videorooms.Created
		Room    videorooms.Room
		Files   []videorooms.Recording
		Member  string
	}
	if err := json.Unmarshal(output, &expected); err != nil {
		t.Fatal("published LiveKit reference did not return its typed results")
	}
	// GetRoom reports LiveKit's enforced private-room policy in the Go interface.
	expected.Room.Privacy = videorooms.Private
	if !reflect.DeepEqual(expected.Created.Room, created.Room) || !reflect.DeepEqual(expected.Room, got) || !reflect.DeepEqual(expected.Files, files) {
		t.Fatal("Go and the published LiveKit SDK returned different room or recording data")
	}
	for _, sample := range []struct {
		token string
		owner bool
	}{{created.Token, true}, {expected.Created.Token, true}, {member, false}, {expected.Member, false}} {
		claims := parse(sample.token)
		permissions, _ := claims["video"].(map[string]any)
		if permissions["room"] != room || permissions["roomJoin"] != true || permissions["canPublish"] != true ||
			permissions["canSubscribe"] != true || permissions["canPublishData"] != true ||
			(permissions["roomAdmin"] == true) != sample.owner || (permissions["canUpdateOwnMetadata"] == true) != sample.owner ||
			!sample.owner && claims["sub"] != "go-livekit-member" {
			t.Fatal("Go and SDK tokens did not grant the same bounded room permissions")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 8 || !reflect.DeepEqual(calls[:4], calls[4:]) {
		t.Fatal("Go and the published SDK did not use the same Twirp endpoints")
	}
}

func TestLiveKitEnvironmentCredentialsStayOnTheirConfiguredOrigin(t *testing.T) {
	t.Setenv("LIVEKIT_URL", "wss://go-livekit-fixture.test")
	t.Setenv("LIVEKIT_API_KEY", "go-livekit-key")
	t.Setenv("LIVEKIT_API_SECRET", "go-livekit-secret")
	if _, err := livekit.New(livekit.Config{}); err != nil {
		t.Fatal("the configured LiveKit origin did not resolve its environment credentials")
	}
	if _, err := livekit.New(livekit.Config{Host: "https://go-livekit-fixture.test/"}); err != nil {
		t.Fatal("the equivalent HTTPS server origin did not resolve its environment credentials")
	}
	if _, err := livekit.New(livekit.Config{Host: "wss://go-other-livekit.test"}); err == nil {
		t.Fatal("a replacement LiveKit origin received environment credentials")
	}
}

const publishedLiveKitScript = `
import { createProvider } from '@molecule/api-video-rooms-livekit'
const [host, apiKey, apiSecret, expiration] = process.argv.slice(1)
const name = 'go-livekit-fixture'
const expiresAt = new Date(expiration)
const provider = createProvider({ host, apiKey, apiSecret })
const Created = await provider.createRoom({ name, maxParticipants: 4, expiresAt })
const Room = await provider.getRoom(name)
const Files = await provider.listRecordings(name)
const Member = await provider.createMeetingToken(name, { userName: 'go-livekit-member', expiresAt })
await provider.deleteRoom(name)
process.stdout.write(JSON.stringify({ Created, Room, Files, Member }))
`
