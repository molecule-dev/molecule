package fitbit

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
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
)

type fixtureStores struct {
	mu          sync.Mutex
	verifiers   map[string]string
	connections map[string]wearable.Connection
}

func (s *fixtureStores) Read(_ context.Context, user, provider string) (*wearable.Connection, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	connection, ok := s.connections[user+":"+provider]
	if !ok {
		return nil, nil
	}
	return &connection, nil
}

func (s *fixtureStores) Write(_ context.Context, provider string, connection wearable.Connection) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.connections[connection.UserID+":"+provider] = connection
	return nil
}

func (s *fixtureStores) Remove(_ context.Context, user, provider string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.connections, user+":"+provider)
	return nil
}

func (s *fixtureStores) Put(_ context.Context, state, verifier string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.verifiers[state] = verifier
	return nil
}

func (s *fixtureStores) Take(_ context.Context, state string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	verifier := s.verifiers[state]
	delete(s.verifiers, state)
	return verifier, nil
}

func TestFitbitPKCEAndNormalizedActivity(t *testing.T) {
	t.Setenv("OAUTH_FITBIT_CLIENT_SECRET", "")
	const user = "go-fitbit-user"
	const date wearable.Date = "2026-12-07"
	var grants, refreshes, revocations atomic.Int64
	var sentChallenge atomic.Value
	var reference atomic.Bool
	clock := time.Date(2026, time.December, 7, 23, 0, 0, 0, time.UTC)
	store := &fixtureStores{verifiers: make(map[string]string), connections: make(map[string]wearable.Connection)}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasPrefix(r.URL.Path, "/1/") {
			if r.Header.Get("Authorization") != "Bearer go-fitbit-fresh" || r.Header.Get("Accept-Language") != "metric" {
				t.Error("Fitbit API did not receive the current scoped identity and metric locale")
			}
		} else {
			if r.ParseForm() != nil || r.Form.Has("client_secret") || r.Header.Get("Authorization") != "" {
				t.Error("Fitbit public OAuth client used confidential credentials")
			}
			if (r.URL.Path != "/oauth2/revoke" || !reference.Load()) && r.Form.Get("client_id") != "go-fitbit-client" {
				t.Error("Fitbit did not identify the public OAuth client")
			}
		}
		switch r.URL.Path {
		case "/oauth2/token":
			switch r.Form.Get("grant_type") {
			case "authorization_code":
				grants.Add(1)
				fingerprint := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
				if fingerprint == [32]byte{} || base64.RawURLEncoding.EncodeToString(fingerprint[:]) != sentChallenge.Load() ||
					r.Form.Get("code") != "go-fitbit-code" || r.Form.Get("redirect_uri") != "https://app.example.invalid/go-fitbit" {
					t.Error("Fitbit exchange lost its PKCE proof, code or callback")
				}
				_, _ = w.Write([]byte(`{"access_token":"go-expired-at-issue","refresh_token":"go-fitbit-first","expires_in":0,"user_id":"go-fitbit-id","scope":"profile activity"}`))
			case "refresh_token":
				refreshes.Add(1)
				if r.Form.Get("refresh_token") != "go-fitbit-first" {
					t.Error("Fitbit refresh did not use the saved rotation credential")
				}
				_, _ = w.Write([]byte(`{"access_token":"go-fitbit-fresh","refresh_token":"go-fitbit-next","expires_in":3600}`))
			default:
				t.Error("unexpected Fitbit grant")
			}
		case "/oauth2/revoke":
			revocations.Add(1)
			if r.Form.Get("token") != "go-fitbit-fresh" {
				t.Error("Fitbit revoke did not send its token field")
			}
			w.WriteHeader(http.StatusBadGateway)
		case "/1/user/-/activities/date/2026-12-07.json":
			_, _ = w.Write([]byte(`{"summary":{"steps":8750,"distances":[{"activity":"walk","distance":1.2},{"activity":"total","distance":6.1}],"veryActiveMinutes":20,"fairlyActiveMinutes":12,"lightlyActiveMinutes":7,"restingHeartRate":53,"caloriesOut":2400,"floors":4}}`))
		case "/1/user/-/sleep/date/2026-12-07.json":
			_, _ = w.Write([]byte(`{"sleep":[{"logId":123,"dateOfSleep":"2026-12-07","startTime":"2026-12-07T00:10:00.000","endTime":"2026-12-07T06:10:00.000","duration":21600000,"efficiency":90,"isMainSleep":true,"levels":{"summary":{"wake":{"minutes":25},"deep":{"minutes":85}},"data":[{"dateTime":"2026-12-07T00:10:00.000","level":"deep","seconds":60}]}}]}`))
		case "/1/user/-/activities/heart/date/2026-12-07/1d.json":
			_, _ = w.Write([]byte(`{"activities-heart":[{"dateTime":"2026-12-07","value":{"restingHeartRate":54,"heartRateZones":[{"name":"go-fat-burn","min":100,"max":130,"minutes":12,"caloriesOut":95},{"name":"missing-bounds","min":20}]}}]}`))
		case "/1/user/-/body/log/weight/date/2026-12-01/2026-12-31.json":
			const weights = `{"logId":991,"date":"2026-12-31","time":"20:00:00","weight":76.5,"bmi":24.1},{"logId":990,"date":"2026-12-01","weight":78.3}`
			if reference.Load() {
				_, _ = w.Write([]byte(`{"weight":[` + weights + `]}`))
			} else {
				_, _ = w.Write([]byte(`{"weight":[` + weights + `,{"date":"2027-01-01","weight":79}]}`))
			}
		default:
			t.Error("unexpected Fitbit endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	p, err := New(Config{Verifiers: store, OAuthConfig: OAuthConfig{ClientID: "go-fitbit-client", RedirectURI: "https://app.example.invalid/go-fitbit", Store: store,
		APIBaseURL: server.URL + "/1", AuthorizationURL: server.URL + "/oauth2/authorize", TokenURL: server.URL + "/oauth2/token",
		RevocationURL: server.URL + "/oauth2/revoke", Clock: func() time.Time { return clock }}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	start, err := p.StartAuthorize(ctx)
	if err != nil {
		t.Fatal(err)
	}
	target, err := url.Parse(start.URL)
	if err != nil || target.Query().Get("state") != start.State || start.State == "" || target.Query().Get("code_challenge_method") != "S256" || target.Query().Get("code_challenge") == "" {
		t.Fatal("Fitbit authorize did not publish state and the S256 challenge")
	}
	sentChallenge.Store(target.Query().Get("code_challenge"))
	if _, err := p.ConnectCallback(ctx, user, "go-fitbit-code", "go-wrong-state", start.State); !errors.Is(err, wearable.ErrAuthorization) || grants.Load() != 0 {
		t.Fatal("wrong state reached the token exchange")
	}
	connection, err := p.ConnectCallback(ctx, user, "go-fitbit-code", start.State, start.State)
	if err != nil || connection.UserID != user || connection.ProviderAccountID != "go-fitbit-id" || connection.ConnectedAt != clock.UnixMilli() || grants.Load() != 1 {
		t.Fatal("Fitbit did not save the authenticated user and account mapping")
	}
	if _, err := p.ConnectCallback(ctx, user, "go-fitbit-code", start.State, start.State); !errors.Is(err, wearable.ErrAuthorization) || grants.Load() != 1 {
		t.Fatal("OAuth callback could reuse a PKCE verifier")
	}
	activity, err := p.GetDailyActivity(ctx, user, date)
	if err != nil || activity.DistanceMeters != 6100 || activity.ActiveMinutes != 39 || activity.RestingHeartRate == nil || *activity.RestingHeartRate != 53 || refreshes.Load() != 1 {
		t.Fatal("Fitbit daily activity or proactive refresh was misnormalized")
	}
	sleep, err := p.GetDailySleep(ctx, user, date)
	if err != nil || len(sleep) != 1 || !sleep[0].IsMainSleep || sleep[0].TimeAsleepMinutes != 324 || len(sleep[0].Segments) != 1 ||
		sleep[0].Segments[0].End != "2026-12-07T00:11:00.000Z" || sleep[0].StageSummary == nil || sleep[0].StageSummary.AwakeMinutes == nil || *sleep[0].StageSummary.AwakeMinutes != 25 {
		t.Fatal("Fitbit sleep durations, stages or time conversion changed")
	}
	zones, err := p.GetDailyHeartRate(ctx, user, date)
	if err != nil || len(zones.Zones) != 1 || zones.Zones[0].MaxBPM != 130 || zones.RestingHeartRate == nil || *zones.RestingHeartRate != 54 {
		t.Fatal("Fitbit heart-rate zones or resting BPM changed")
	}
	weights, err := p.GetWeight(ctx, user, wearable.DateRange{Start: "2026-12-01", End: "2027-02-01"})
	if err != nil || len(weights) != 2 || weights[0].RecordedAt != "2026-12-01T00:00:00Z" || weights[1].WeightKG != 76.5 {
		t.Fatal("Fitbit weight date cap, normalization or ordering changed")
	}
	if err := p.Disconnect(ctx, user); err != nil || revocations.Load() != 1 {
		t.Fatal("disconnect did not attempt revocation")
	}
	if _, err := p.GetDailyActivity(ctx, user, date); !errors.Is(err, wearable.ErrNotConnected) {
		t.Fatal("failed upstream revoke retained the stored credential")
	}
	t.Run("published provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_FITBIT_NODE_DIR")
		if fixture == "" {
			t.Skip("set MOLECULE_TEST_FITBIT_NODE_DIR to the pinned npm fixture")
		}
		reference.Store(true)
		verifier := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
		proof := sha256.Sum256([]byte(verifier))
		sentChallenge.Store(base64.RawURLEncoding.EncodeToString(proof[:]))
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "-e", publishedFitbitScript, server.URL)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
		output, err := command.Output()
		var got normalizedReadings
		want := normalizedReadings{activity, sleep, zones, weights}
		if err != nil || json.Unmarshal(output, &got) != nil || !reflect.DeepEqual(got, want) {
			t.Fatal("published Fitbit readings or OAuth lifecycle differed from Go")
		}
		if grants.Load() != 2 || refreshes.Load() != 2 || revocations.Load() != 2 {
			t.Fatal("published Fitbit did not exchange, refresh and revoke the same fixture grants")
		}
	})
}

type normalizedReadings struct {
	Activity wearable.DailyActivity
	Sleep    []wearable.SleepSession
	Heart    wearable.HeartRateSummary
	Weight   []wearable.WeightEntry
}

const publishedFitbitScript = `
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-wearable-fitbit'
const [origin] = process.argv.slice(1)
const user = 'go-fitbit-user'
const day = '2026-12-07'
const clock = Date.parse(day + 'T23:00:00Z')
const verifiers = new Map()
let connection
const provider = createProvider({
  clientId: 'go-fitbit-client',
  clientSecret: '',
  redirectUri: 'https://app.example.invalid/go-fitbit',
  apiBaseUrl: origin + '/1',
  authorizeUrl: origin + '/oauth2/authorize',
  tokenUrl: origin + '/oauth2/token',
  revokeUrl: origin + '/oauth2/revoke',
  randomBytes: (count) => new Uint8Array(count).fill(7),
  now: () => clock,
  codeVerifierStore: {
    put: async (state, verifier) => { verifiers.set(state, verifier) },
    take: async (state) => { const value = verifiers.get(state); verifiers.delete(state); return value ?? null },
  },
  credentialsStore: {
    read: async (id, name) => id === user && name === 'fitbit' ? connection ?? null : null,
    write: async (name, value) => { assert.equal(name, 'fitbit'); connection = { ...value } },
    remove: async (id, name) => { assert.equal(id, user); assert.equal(name, 'fitbit'); connection = undefined },
  }
})
const auth = await provider.startAuthorize()
const authorization = new URL(auth.url)
assert.equal(authorization.searchParams.get('state'), auth.state)
assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
const linked = await provider.connectWithVerifier(user, 'go-fitbit-code', verifiers.get(auth.state))
assert.equal(linked.connectedAt, clock)
assert.equal(linked.providerAccountId, 'go-fitbit-id')
const Activity = await provider.getDailyActivity(user, day)
assert.equal(connection.refreshToken, 'go-fitbit-next')
const Sleep = await provider.getDailySleep(user, day)
const Heart = await provider.getDailyHeartRate(user, day)
const Weight = await provider.getWeight(user, { start: '2026-12-01', end: '2026-12-31' })
await provider.disconnect(user)
assert.equal(connection, undefined)
await assert.rejects(provider.getDailyActivity(user, day), /connection not found/)
process.stdout.write(JSON.stringify({ Activity, Sleep, Heart, Weight }))
`
