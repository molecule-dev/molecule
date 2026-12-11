package app

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/reputation"
)

func TestSQLiteReputationHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-reputation.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite reputation fixture")
	}
	reputationHTTP(t, pool, 200)
}

func TestPostgreSQLReputationHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL reputation fixture")
	}
	reputationHTTP(t, pool, 500)
}

func reputationHTTP(t *testing.T, pool database.Pool, malformedIDStatus int) {
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceReputation}, ReputationThresholds: []int64{0, 10, 30, 60}})
	_, user := f.signup("go-reputation-user")
	_, other := f.signup("go-reputation-other")
	base := "/api/users/" + user
	service, ok := bond.Get[*reputation.Service](f.runtime.Registry(), reputation.Category)
	if !ok || service == nil {
		t.Fatal("reputation service is unavailable through the app registry")
	}
	score := func(path string) reputation.Score {
		t.Helper()
		var value reputation.Score
		if json.Unmarshal(f.call(200, "GET", path+"/reputation", "", "").Body.Bytes(), &value) != nil {
			t.Fatal("public reputation did not return its score")
		}
		return value
	}
	if got := score(base); got.Score != 0 || got.Level != 0 || got.UpdatedAt != "1970-01-01T00:00:00.000Z" || got.UserID != user {
		t.Fatal("unstarted account did not return the default score")
	}
	if got := score("/api/users/" + uuid.New()); got.Score != 0 || got.Level != 0 {
		t.Fatal("missing score lookup did not return a neutral snapshot")
	}
	incompatible := "/api/users/go-invalid"
	if malformedIDStatus == 200 {
		if got := score(incompatible); got.UserID != "go-invalid" || got.Score != 0 {
			t.Fatal("SQLite read did not return the native neutral result")
		}
		if body := f.call(200, "GET", incompatible+"/badges", "", "").Body.String(); body != "[]" {
			t.Fatal("SQLite read did not return the native empty badge list")
		}
	} else {
		for path, key := range map[string]string{"reputation": "reputation.error.readFailed", "badges": "reputation.error.badgesFailed"} {
			var result struct{ ErrorKey string }
			body := f.call(malformedIDStatus, "GET", incompatible+"/"+path, "", "").Body.Bytes()
			if json.Unmarshal(body, &result) != nil || result.ErrorKey != key {
				t.Fatalf("PostgreSQL identifier failure did not return %s", key)
			}
		}
	}
	f.call(405, "POST", base+"/reputation", "", `{"delta":9999}`)
	if _, err := service.RecordEvent(t.Context(), uuid.New(), "go-vote", 10, reputation.Source{}); !errors.Is(err, reputation.ErrUnknown) {
		t.Fatal("an absent account accepted a reputation mutation")
	}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			if _, err := service.RecordEvent(t.Context(), user, "go-vote", 4, reputation.Source{ID: "go-source", Metadata: map[string]any{"kind": "go-audit"}}); err != nil {
				t.Error("concurrent reputation event could not commit")
			}
			if _, err := service.AwardBadge(t.Context(), user, "go-first"); err != nil {
				t.Error("idempotent badge award failed")
			}
		})
	}
	wg.Wait()
	if snap := score(base); snap.Score != 48 || snap.Level != 2 {
		t.Fatal("a concurrent event or configured threshold was lost")
	}
	if snap := score("/api/users/" + other); snap.Score != 0 || snap.Level != 0 {
		t.Fatal("another account's score changed")
	}
	if _, err := service.RecordEvent(t.Context(), user, "go-overflow", math.MaxInt32, reputation.Source{}); !errors.Is(err, reputation.ErrOverflow) {
		t.Fatal("out-of-range score was accepted")
	}
	rows, err := service.GetEvents(t.Context(), user, 0)
	if err != nil || len(rows) != 12 || rows[0].SourceID == nil || *rows[0].SourceID != "go-source" || rows[0].Metadata["kind"] != "go-audit" || rows[0].CreatedAt <= rows[1].CreatedAt {
		t.Fatal("event audit history changed, partially committed, or lost its order")
	}
	if changed, err := service.RecordEvent(t.Context(), user, "go-penalty", -60, reputation.Source{}); err != nil || changed.Score != -12 || changed.Level != 0 {
		t.Fatal("negative reputation events did not clamp the level")
	}
	if rows, err := service.GetEvents(t.Context(), user, 1); err != nil || len(rows) != 1 || rows[0].Kind != "go-penalty" ||
		rows[0].Delta != -60 || rows[0].Metadata != nil || rows[0].SourceID != nil {
		t.Fatal("bounded history did not retain the newest event and nullable source fields")
	}
	var badges []reputation.Badge
	if json.Unmarshal(f.call(200, "GET", base+"/badges", "", "").Body.Bytes(), &badges) != nil || len(badges) != 1 || badges[0].UserID != user || !isID(badges[0].ID) {
		t.Fatal("public badge list did not retain the single idempotent award")
	}
	if badge, err := service.AwardBadge(t.Context(), user, "go-first"); err != nil || badge != badges[0] {
		t.Fatal("repeat badge award changed an existing identity or timestamp")
	}
	for _, want := range []bool{true, false} {
		if removed, err := service.RevokeBadge(t.Context(), user, "go-first"); removed != want || err != nil {
			t.Fatal("badge revocation failed to report the actual change")
		}
	}
	if body := f.call(200, "GET", base+"/badges", "", "").Body.String(); body != "[]" {
		t.Fatal("revoked badge was still visible")
	}
}

func TestReputationLevelContract(t *testing.T) {
	for _, fixture := range []struct {
		score int64
		want  int
	}{{-1, 0}, {0, 0}, {99, 0}, {100, 1}, {499, 1}, {500, 2}, {1000, 3}, {5000, 4}, {math.MaxInt32, 4}} {
		if got := reputation.Level(fixture.score, nil); got != fixture.want {
			t.Errorf("score %d returned level %d, want %d", fixture.score, got, fixture.want)
		}
	}
	if reputation.Level(1000, []int64{}) != 0 || reputation.Level(10, []int64{0, 10, 10, 11}) != 2 {
		t.Fatal("empty or repeated custom thresholds changed their level semantics")
	}
}
