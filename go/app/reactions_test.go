package app

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/project"
	"github.com/molecule-dev/molecule/go/resources/reaction"
)

func TestSQLiteReactionsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-reactions.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite reaction fixture")
	}
	reactionHTTP(t, pool)
}

func TestPostgreSQLReactionsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL reaction fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	reactionHTTP(t, pool)
}

func reactionHTTP(t *testing.T, pool database.Pool) {
	const publicParent = "/api/go-post/go-public/reactions"
	const absentParent = "/api/go-post/go-absent/reactions"
	const freshParent = "/api/go-unknown/go-opaque/reactions"
	const normal = `{"type":"like"}`
	policies := map[string]resource.AccessPolicy{"go-post": func(ctx context.Context, tx database.DataStore, req resource.AccessRequest) (bool, error) {
		if req.ResourceID != "go-public" {
			return false, nil
		}
		return resource.Public(ctx, tx, req)
	}}
	f := newResourceFixture(t, Config{Database: pool, ResourceAccess: policies, Resources: []Resource{ResourceUser, ResourceProject, ResourceReaction}})
	owner, ownerID := f.signup("go-reaction-owner")
	other, otherID := f.signup("go-reaction-other")
	// Later changes to the caller's policy map cannot weaken the mounted app.
	policies["go-post"] = nil
	f.call(401, "POST", publicParent, "", normal)
	f.call(400, "POST", publicParent, owner, `{"type":1}`)
	f.call(400, "POST", publicParent, owner, `{"type":"`+strings.Repeat("🙂", 26)+`"}`)
	f.call(404, "GET", absentParent, "", "")
	f.call(404, "POST", absentParent, owner, normal)
	f.call(404, "GET", freshParent, owner, "")
	f.call(404, "POST", freshParent, owner, normal)
	var parent project.Project
	if json.Unmarshal(f.call(201, "POST", "/api/projects", owner, `{"name":"Go private discussion","projectType":"api"}`).Body.Bytes(), &parent) != nil || !isID(parent.ID) {
		t.Fatal("private Project fixture could not be created")
	}
	private := "/api/project/" + parent.ID + "/reactions"
	f.call(404, "GET", private, "", "")
	f.call(404, "GET", private, other, "")
	f.call(404, "POST", private, other, normal)
	f.call(201, "POST", private, owner, normal)
	f.call(404, "DELETE", private, other, "")
	f.call(200, "GET", private, owner, "")

	decode := func(data []byte) reaction.Reaction {
		t.Helper()
		var value reaction.Reaction
		if json.Unmarshal(data, &value) != nil || !isID(value.ID) || value.ResourceType != "go-post" || value.ResourceID != "go-public" ||
			value.CreatedAt == "" || value.UpdatedAt == "" {
			t.Fatal("reaction response did not contain its canonical parent, timestamps, and identity")
		}
		return value
	}
	liked := decode(f.call(201, "POST", publicParent, owner, normal).Body.Bytes())
	repeated := decode(f.call(201, "POST", publicParent, owner, normal).Body.Bytes())
	otherReaction := decode(f.call(201, "POST", publicParent, other, normal).Body.Bytes())
	f.call(201, "POST", publicParent, owner, `{"type":"🙂"}`)
	if repeated.ID != liked.ID || otherReaction.ID == liked.ID || liked.UserID != ownerID || otherReaction.UserID != otherID {
		t.Fatal("reaction idempotency conflated different viewers")
	}
	summary := func(token string) reaction.Summary {
		t.Helper()
		var output reaction.Summary
		response := f.call(200, "GET", publicParent, token, "")
		if json.Unmarshal(response.Body.Bytes(), &output) != nil || output.Counts == nil || output.UserReactions == nil ||
			response.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("response did not carry a private summary with stable collection keys")
		}
		return output
	}
	if got := summary(""); got.Total != 3 || got.Counts["like"] != 2 || got.Counts["🙂"] != 1 || len(got.UserReactions) != 0 {
		t.Fatal("anonymous summary leaked individual reactions or miscounted totals")
	}
	if got := summary(owner); len(got.UserReactions) != 2 {
		t.Fatal("authenticated summary did not include both caller types")
	}
	f.call(204, "DELETE", publicParent+"?type=like", owner, "")
	if got := summary(other); got.Total != 2 || got.Counts["like"] != 1 || len(got.UserReactions) != 1 || got.UserReactions[0] != "like" {
		t.Fatal("one owner's delete removed other owners' reactions or the wrong type")
	}
	f.call(204, "DELETE", publicParent, owner, "")
	if got := summary(owner); got.Total != 1 || len(got.UserReactions) != 0 {
		t.Fatal("owner-scoped cleanup retained the caller's reactions")
	}

	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	svc := reaction.New(store, resource.NewAccess(map[string]resource.AccessPolicy{"go-post": resource.Public}), nil)
	const workers = 8
	var wg sync.WaitGroup
	ids := make(chan string, workers)
	req := resource.AccessRequest{ViewerID: ownerID, ResourceType: "go-post", ResourceID: "go-concurrency"}
	for range workers {
		wg.Go(func() {
			result, err := svc.Add(t.Context(), req, "love")
			if err != nil {
				t.Error("concurrent idempotent add failed")
				return
			}
			ids <- result.ID
		})
	}
	wg.Wait()
	close(ids)
	for id := range ids {
		got, err := svc.ForUser(t.Context(), req)
		if err != nil || len(got) != 1 || got[0].ID != id {
			t.Fatal("concurrent reaction adds did not return the same single record")
		}
	}
}
