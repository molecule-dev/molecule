package oura

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/wearable"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type memoryStore struct {
	mu   sync.Mutex
	data map[[2]string]wearable.Connection
}

func (s *memoryStore) Read(_ context.Context, user, provider string) (*wearable.Connection, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	connection, ok := s.data[[2]string{user, provider}]
	if !ok {
		return nil, nil
	}
	return &connection, nil
}

func (s *memoryStore) Write(_ context.Context, provider string, connection wearable.Connection) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data == nil {
		s.data = make(map[[2]string]wearable.Connection)
	}
	s.data[[2]string{connection.UserID, provider}] = connection
	return nil
}

func (s *memoryStore) Remove(_ context.Context, user, provider string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.data, [2]string{user, provider})
	return nil
}

func TestOuraTokenRotationAndWearableData(t *testing.T) {
	var refreshes, revocations atomic.Int64
	const date wearable.Date = "2026-12-07"
	const userID = "go-oura-account"
	store := new(memoryStore)
	clock := time.Date(2026, time.December, 7, 23, 0, 0, 0, time.UTC)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasPrefix(r.URL.Path, "/oauth/") {
			id, secret, ok := r.BasicAuth()
			if !ok || id != "go-client" || secret != "go-test-client" || r.Method != http.MethodPost || r.ParseForm() != nil {
				t.Error("Oura OAuth did not use the configured confidential client")
			}
		}
		switch r.URL.Path {
		case "/oauth/token":
			if r.Form.Get("grant_type") == "authorization_code" && r.Form.Get("code") == "go-authorization" && r.Form.Get("redirect_uri") == "https://app.example.invalid/go-oura" {
				_, _ = w.Write([]byte(`{"access_token":"go-first-token","refresh_token":"go-rotate-first","expires_in":120,"scope":"daily heartrate"}`))
			} else if r.Form.Get("grant_type") == "refresh_token" && r.Form.Get("refresh_token") == "go-rotate-first" {
				refreshes.Add(1)
				_, _ = w.Write([]byte(`{"access_token":"go-current-token","refresh_token":"go-rotated-next","expires_in":120}`))
			} else {
				t.Error("unexpected Oura token grant")
				w.WriteHeader(http.StatusBadRequest)
			}
		case "/oauth/revoke":
			revocations.Add(1)
			if r.Form.Get("access_token") != "go-current-token" || r.Form.Has("token") {
				t.Error("Oura revoke did not use its access_token form field")
			}
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/v2/usercollection/daily_activity", "/v2/usercollection/sleep", "/v2/usercollection/heartrate":
			if r.Header.Get("Authorization") == "Bearer go-first-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if r.Header.Get("Authorization") != "Bearer go-current-token" {
				t.Error("data request did not load the current credential for the user")
			}
			if r.URL.Path == "/v2/usercollection/heartrate" {
				if r.URL.Query().Get("start_datetime") != string(date)+"T00:00:00+00:00" || r.URL.Query().Get("end_datetime") != string(date)+"T23:59:59+00:00" {
					t.Error("heart rate request did not use the requested UTC day")
				}
				_, _ = w.Write([]byte(`{"data":[{"bpm":0},{"bpm":62},{"bpm":48},{"bpm":77}]}`))
				return
			}
			if r.URL.Query().Get("start_date") != string(date) || r.URL.Query().Get("end_date") != string(date) {
				t.Error("data request lost the requested day")
			}
			if strings.HasSuffix(r.URL.Path, "/daily_activity") {
				_, _ = w.Write([]byte(`{"data":[{"day":"2026-12-07","steps":6457,"equivalent_walking_distance":4321,"total_calories":2087,"high_activity_time":180,"medium_activity_time":260,"low_activity_time":40}]}`))
			} else {
				_, _ = w.Write([]byte(`{"data":[{"id":"go-nap","day":"2026-12-07","bedtime_start":"2026-12-07T12:00:00Z","bedtime_end":"2026-12-07T12:30:00Z","total_sleep_duration":1800},{"id":"go-main","type":"long_sleep","bedtime_start":"2026-12-07T00:00:00+02:00","bedtime_end":"2026-12-07T06:00:00+02:00","total_sleep_duration":18000,"time_in_bed":21600,"awake_time":600,"rem_sleep_duration":6000,"sleep_phase_5_min":"1123345"}]}`))
			}
		default:
			t.Error("unexpected Oura API endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	active, err := New(Config{ClientID: "go-client", ClientSecret: "go-test-client", RedirectURI: "https://app.example.invalid/go-oura", Store: store,
		APIBaseURL: server.URL + "/v2", AuthorizationURL: server.URL + "/oauth/authorize", TokenURL: server.URL + "/oauth/token",
		RevocationURL: server.URL + "/oauth/revoke", Clock: func() time.Time { return clock }})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := wearable.GetProvider(registry, "oura"); !errors.Is(err, wearable.ErrUnbonded) {
		t.Fatal("missing named wearable provider did not fail closed")
	}
	if err := wearable.SetProvider(registry, Name, active); err != nil || !wearable.HasProvider(registry, Name) {
		t.Fatal("could not register Oura as the named provider")
	}
	listed, err := wearable.ListProviders(registry)
	if err != nil || len(listed) != 1 || listed[0].Name != Name {
		t.Fatal("named wearable enumeration lost the provider")
	}
	start, err := active.StartAuthorize()
	if err != nil {
		t.Fatal(err)
	}
	authorize, err := url.Parse(start.URL)
	if err != nil || start.State == "" || authorize.Query().Get("state") != start.State || authorize.Query().Get("scope") != "daily heartrate personal session" || authorize.Query().Has("client_secret") {
		t.Fatal("Oura authorization URL lost state or exposed confidential credentials")
	}
	ctx := t.Context()
	connection, err := active.Connect(ctx, userID, "go-authorization")
	if err != nil || connection.UserID != userID || connection.ProviderAccountID != "" || connection.ExpiresAt == nil || *connection.ExpiresAt != clock.Add(2*time.Minute).UnixMilli() {
		t.Fatal("Oura connection expiry or stable owner was incorrectly persisted")
	}
	var workers sync.WaitGroup
	for range 4 {
		workers.Go(func() {
			activity, err := active.GetDailyActivity(ctx, userID, date)
			if err != nil || activity.Date != date || activity.Steps != 6457 || activity.DistanceMeters != 4321 || activity.ActiveMinutes != 8 {
				t.Errorf("normalized activity did not survive token rotation: %v", err)
			}
		})
	}
	workers.Wait()
	rotated, err := store.Read(ctx, userID, Name)
	if err != nil || rotated == nil || rotated.RefreshToken != "go-rotated-next" || len(rotated.Scopes) != 2 || refreshes.Load() != 1 {
		t.Fatal("concurrent data refresh did not persist one rotation and keep scopes")
	}
	activity, err := active.GetDailyActivity(ctx, userID, date)
	if err != nil {
		t.Fatal(err)
	}
	sleep, err := active.GetDailySleep(ctx, userID, date)
	if err != nil || len(sleep) != 2 || !sleep[0].IsMainSleep || sleep[0].TimeInBedMinutes != 360 || len(sleep[0].Segments) != 5 ||
		sleep[0].Segments[0].Stage != wearable.Deep || sleep[0].Segments[0].DurationSeconds != 600 || sleep[0].Segments[0].Start != "2026-12-06T22:00:00.000Z" {
		t.Fatalf("timezone anchoring, grouped stages or sleep normalization failed: %v", err)
	}
	heart, err := active.GetDailyHeartRate(ctx, userID, date)
	if err != nil || heart.RestingHeartRate == nil || *heart.RestingHeartRate != 48 || heart.Zones != nil {
		t.Fatal("Oura heart-rate summary did not retain the minimum positive sample")
	}
	weight, err := active.GetWeight(ctx, userID, wearable.DateRange{})
	if err != nil || weight == nil || len(weight) != 0 {
		t.Fatal("Oura's unsupported weigh-in query did not produce an empty collection")
	}
	if _, err := active.GetDailySleep(ctx, userID, "2026-02-31"); !errors.Is(err, wearable.ErrDate) {
		t.Fatal("invalid day reached the wearable endpoint")
	}
	if err := active.Disconnect(ctx, userID); err != nil || revocations.Load() != 1 {
		t.Fatal("provider revoke did not remain best-effort")
	}
	if _, err := active.GetDailyActivity(ctx, userID, date); !errors.Is(err, wearable.ErrNotConnected) {
		t.Fatal("an upstream revoke failure left a usable local credential")
	}
	t.Run("published provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_OURA_NODE_DIR")
		if fixture == "" {
			t.Skip("set MOLECULE_TEST_OURA_NODE_DIR to the pinned npm fixture")
		}
		want := publishedReadings{activity, sleep, heart, weight}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "-e", publishedOuraScript, server.URL)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var got publishedReadings
		if err != nil || json.Unmarshal(output, &got) != nil || !reflect.DeepEqual(got, want) {
			t.Fatal("published Oura readings or OAuth lifecycle differed from Go")
		}
		if refreshes.Load() != 2 || revocations.Load() != 2 {
			t.Fatal("the published provider did not rotate and revoke the same configured fixture grants")
		}
	})
}

type publishedReadings struct {
	Activity wearable.DailyActivity
	Sleep    []wearable.SleepSession
	Heart    wearable.HeartRateSummary
	Weight   []wearable.WeightEntry
}

const publishedOuraScript = `
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-wearable-oura'
const [origin] = process.argv.slice(1)
const user = 'go-oura-account'
const date = '2026-12-07'
const clock = Date.parse(date + 'T23:00:00Z')
let connection
const provider = createProvider({
  clientId: 'go-client',
  clientSecret: 'go-test-client',
  redirectUri: 'https://app.example.invalid/go-oura',
  apiBaseUrl: origin + '/v2',
  authorizeUrl: origin + '/oauth/authorize',
  tokenUrl: origin + '/oauth/token',
  revokeUrl: origin + '/oauth/revoke',
  now: () => clock,
  credentialsStore: {
    read: async (id, name) => id === user && name === 'oura' ? connection ?? null : null,
    write: async (name, next) => { assert.equal(name, 'oura'); connection = { ...next } },
    remove: async (id, name) => { assert.equal(id, user); assert.equal(name, 'oura'); connection = undefined },
  },
})
const authorize = provider.startAuthorize()
const url = new URL(authorize.url)
assert.equal(url.searchParams.get('state'), authorize.state)
assert.equal(url.searchParams.get('scope'), 'daily heartrate personal session')
assert.equal(url.searchParams.has('client_secret'), false)
await provider.connect(user, 'go-authorization')
assert.equal(connection.connectedAt, clock)
assert.equal(connection.expiresAt, clock + 120_000)
const Activity = await provider.getDailyActivity(user, date)
assert.equal(connection.refreshToken, 'go-rotated-next')
assert.deepEqual(connection.scopes, ['daily', 'heartrate'])
const Sleep = await provider.getDailySleep(user, date)
const Heart = await provider.getDailyHeartRate(user, date)
const Weight = await provider.getWeight(user, { start: date, end: date })
await provider.disconnect(user)
assert.equal(connection, undefined)
await assert.rejects(provider.getDailyActivity(user, date), /connection not found/)
process.stdout.write(JSON.stringify({ Activity, Sleep, Heart, Weight }))
`
