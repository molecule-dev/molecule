package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/follow"
)

func TestSQLiteFollowConcurrentHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-follow.sqlite"))
	if err != nil {
		t.Fatal("SQLite follow fixture could not open")
	}
	followConcurrentHTTP(t, pool)
}

func TestPostgreSQLFollowConcurrentHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL follow fixture could not open")
	}
	followConcurrentHTTP(t, pool)
}

func followConcurrentHTTP(t *testing.T, pool database.Pool) {
	const target = "go-content/go-article"
	const operation = "/api/follow/" + target
	const followers = "/api/" + target + "/followers"
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceFollow}})
	owner, id := fixture.signup("go-follow-owner")
	other, _ := fixture.signup("go-follow-other")
	fixture.call(401, "POST", operation, "", "")
	fixture.call(401, "GET", "/api/following", "", "")
	fixture.call(401, "GET", "/api/follow/check/"+target, "", "")
	var replies [8]*httptest.ResponseRecorder
	var active sync.WaitGroup
	for index := range replies {
		active.Go(func() {
			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, operation, nil)
			req.Header.Set("Authorization", "Bearer "+owner)
			reply := httptest.NewRecorder()
			fixture.runtime.ServeHTTP(reply, req)
			replies[index] = reply
		})
	}
	active.Wait()
	var first follow.Relationship
	for index, reply := range replies {
		var row follow.Relationship
		if reply.Code != 201 || json.Unmarshal(reply.Body.Bytes(), &row) != nil || row.FollowerID != id ||
			!isID(row.ID) || row.CreatedAt == "" || row.TargetType != "go-content" || row.TargetID != "go-article" {
			t.Fatal("concurrent follow did not return its stable public relationship")
		}
		if index == 0 {
			first = row
		} else if row != first {
			t.Fatal("concurrent follow changed the ID or timestamp of the existing relationship")
		}
	}
	load := func(path, token string) follow.Page {
		t.Helper()
		var result follow.Page
		if err := json.Unmarshal(fixture.call(200, "GET", path, token, "").Body.Bytes(), &result); err != nil || result.Data == nil {
			t.Fatal("follow list did not carry its public page shape")
		}
		return result
	}
	public := load(followers+"?limit=2go&offset=0go", "")
	if public.Total != 1 || public.Limit != 2 || public.Offset != 0 || len(public.Data) != 1 || public.Data[0] != first {
		t.Fatal("public followers did not return one relationship with TypeScript pagination")
	}
	private := load("/api/following?limit=99999999999999999999", owner)
	if private.Total != 1 || private.Limit != 500 || load("/api/following", other).Total != 0 {
		t.Fatal("private following leaked the other viewer's relationships or unbounded pagination")
	}
	fixture.call(204, "DELETE", operation, other, "")
	if response := fixture.call(200, "GET", "/api/follow/check/"+target, owner, ""); response.Body.String() != `{"following":true}` {
		t.Fatal("unfollowing from another account removed the owner's relationship")
	}
	fixture.call(204, "DELETE", operation, owner, "")
	fixture.call(204, "DELETE", operation, owner, "")
	if load(followers, "").Total != 0 {
		t.Fatal("repeat unfollow did not preserve the empty target")
	}
}
