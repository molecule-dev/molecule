package app

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/forumthread"
)

func TestSQLiteForumThreadsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-forum.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite forum fixture")
	}
	forumThreadsHTTP(t, pool)
}

func TestPostgreSQLForumThreadsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL forum fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	forumThreadsHTTP(t, pool)
}

func forumThreadsHTTP(t *testing.T, pool database.Pool) {
	const api = "/api/forum/threads"
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceThread, ResourceForumThread}})
	authorToken, author := f.signup("go-forum-author")
	otherToken, other := f.signup("go-forum-other")
	moderatorToken, moderator := f.signup("go-forum-moderator")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-forum-moderators",
		Permissions: []permissions.Permission{{Action: "moderate", Resource: "forum-thread"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+moderator, role.Name, "") != nil {
		t.Fatal("forum moderation policy could not be installed")
	}
	read := func(data []byte) forumthread.Thread {
		t.Helper()
		var value forumthread.Thread
		if json.Unmarshal(data, &value) != nil || !isID(value.ID) || value.CreatedAt == "" {
			t.Fatal("forum response lacked the canonical fields")
		}
		return value
	}
	reply := func(data []byte) forumthread.Reply {
		t.Helper()
		var value forumthread.Reply
		if json.Unmarshal(data, &value) != nil || !isID(value.ID) || !isID(value.ThreadID) {
			t.Fatal("forum reply did not contain its canonical identity")
		}
		return value
	}
	vote := func(path, token string, value, score int) {
		t.Helper()
		var result forumthread.Vote
		if json.Unmarshal(f.call(200, "POST", path+"/vote", token, fmt.Sprintf(`{"value":%d}`, value)).Body.Bytes(), &result) != nil || result.Score != int64(score) {
			t.Fatal("forum score did not reflect the persisted per-user vote")
		}
	}
	f.call(401, "GET", "/api/threads", "", "")
	f.call(200, "GET", api, "", "")
	f.call(400, "GET", api+"?limit=101", "", "")
	f.call(401, "POST", api, "", `{"title":"Go invalid","body":"Go unauthorized"}`)
	first := read(f.call(201, "POST", api, authorToken, `{"title":"Go Café","body":"Go forum fixture","author_id":"go-forged","is_pinned":true,"status":"locked"}`).Body.Bytes())
	if first.AuthorID != author || first.Slug != "go-cafe" || first.Pinned || first.Status != forumthread.Open {
		t.Fatal("new thread trusted caller-supplied privileges or omitted the stable slug")
	}
	path := api + "/" + first.ID
	f.call(404, "PUT", path, authorToken, `{"status":"locked"}`)
	f.call(404, "DELETE", path, otherToken, "")
	f.call(200, "PUT", path, authorToken, `{"title":"Go edited overview"}`)
	if viewed := read(f.call(200, "GET", path, "", "").Body.Bytes()); viewed.ViewCount != 0 || viewed.Slug != first.Slug {
		t.Fatal("read returned an unexpected view count or changed the existing slug")
	}
	if viewed := read(f.call(200, "GET", path, "", "").Body.Bytes()); viewed.ViewCount != 1 {
		t.Fatal("an accepted public view did not advance the count")
	}
	f.call(200, "PUT", path, moderatorToken, `{"is_pinned":true,"status":"locked"}`)
	f.call(400, "POST", path+"/replies", otherToken, `{"body":"Go late reply"}`)
	f.call(200, "PUT", path, moderatorToken, `{"status":"open"}`)
	firstReply := reply(f.call(201, "POST", path+"/replies", otherToken, `{"body":"Go first reply"}`).Body.Bytes())
	nested := fmt.Sprintf(`{"body":"Go nested reply","parent_reply_id":%q}`, firstReply.ID)
	second := read(f.call(201, "POST", api, authorToken, `{"title":"Go other forum","body":"Go unrelated thread"}`).Body.Bytes())
	secondPath := api + "/" + second.ID
	f.call(400, "POST", secondPath+"/replies", authorToken, nested)
	child := reply(f.call(201, "POST", path+"/replies", authorToken, nested).Body.Bytes())
	if child.ParentID == nil || *child.ParentID != firstReply.ID || firstReply.AuthorID != other {
		t.Fatal("threaded reply did not preserve the parent and actor")
	}
	var listed []forumthread.Reply
	if json.Unmarshal(f.call(200, "GET", path+"/replies", "", "").Body.Bytes(), &listed) != nil || len(listed) != 2 || listed[0].ID != firstReply.ID {
		t.Fatal("public replies did not include both levels")
	}
	vote(path, otherToken, 1, 1)
	vote(path, otherToken, 1, 1)
	vote(path, otherToken, -1, -1)
	vote(api+"/replies/"+firstReply.ID, authorToken, 1, 1)
	vote(api+"/replies/"+firstReply.ID, authorToken, -1, -1)
	f.call(404, "DELETE", api+"/replies/"+firstReply.ID, authorToken, "")
	f.call(204, "DELETE", api+"/replies/"+firstReply.ID, moderatorToken, "")
	f.call(404, "POST", api+"/replies/"+firstReply.ID+"/vote", authorToken, `{"value":1}`)
	if json.Unmarshal(f.call(200, "GET", path+"/replies", "", "").Body.Bytes(), &listed) != nil || len(listed) != 2 ||
		!listed[0].Deleted || listed[0].Body != "[deleted]" || listed[1].ID != child.ID {
		t.Fatal("moderation did not redact the deleted body and retain child replies")
	}
	var pinned forumthread.Page
	if json.Unmarshal(f.call(200, "GET", api+"?sort=pinned&limit=1", "", "").Body.Bytes(), &pinned) != nil ||
		pinned.Total != 2 || len(pinned.Data) != 1 || pinned.Data[0].ID != first.ID || pinned.Data[0].ReplyCount != 2 {
		t.Fatal("pinned listing or reply count drifted after updates")
	}

	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	svc := forumthread.New(store, access, nil)
	var wg sync.WaitGroup
	for round := range 12 {
		wg.Go(func() {
			actor := []string{author, other}[round%2]
			if _, err := svc.CastVote(t.Context(), actor, forumthread.ThreadVote, second.ID, 1); err != nil {
				t.Error("concurrent vote could not acquire the target and actor state")
			}
			if _, err := svc.Read(t.Context(), second.ID, true); err != nil {
				t.Error("concurrent view increment failed")
			}
		})
	}
	wg.Wait()
	if after, err := svc.Read(t.Context(), second.ID, false); err != nil || after.VoteScore != 2 || after.ViewCount != 12 {
		t.Fatal("concurrent votes and views lost writes or applied a duplicate vote")
	}
	const votes = "forum_votes"
	f.call(204, "DELETE", path, moderatorToken, "")
	f.call(404, "GET", path+"/replies", "", "")
	if count, err := store.Count(t.Context(), votes, nil); err != nil || count != 2 {
		t.Fatal("thread deletion missed associated votes or removed another thread's votes")
	}
}
