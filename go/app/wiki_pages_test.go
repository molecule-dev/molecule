package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/wikipage"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteWikiPagesHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-wiki-pages.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite wiki fixture")
	}
	wikiPagesHTTP(t, pool)
}

func TestPostgreSQLWikiPagesHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL wiki fixture")
	}
	wikiPagesHTTP(t, pool)
}

func wikiPagesHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	index := &wikiTestIndex{documents: make(map[string]search.Document)}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceWikiPage}, WikiPageSearch: index})
	ownerToken, owner := f.signup("go-wiki-owner")
	readerToken, reader := f.signup("go-wiki-reader")
	service, ok := bond.Get[*wikipage.Service](f.runtime.Registry(), wikipage.Category)
	if !ok {
		t.Fatal("wiki service is unavailable through the app registry")
	}
	spaceID, err := service.CreateSpace(t.Context(), owner, "Go private", "go-private", false)
	if err != nil {
		t.Fatal(err)
	}
	publicID, err := service.CreateSpace(t.Context(), owner, "Go public", "go-public", true)
	if err != nil {
		t.Fatal(err)
	}
	foreignID, err := service.CreateSpace(t.Context(), reader, "Go foreign", "go-foreign", false)
	if err != nil {
		t.Fatal(err)
	}
	publicSpace, err := service.AccessibleSpace(t.Context(), reader, publicID)
	if err != nil || publicSpace.ID != publicID || publicSpace.OwnerID != owner || !publicSpace.IsPublic || publicSpace.Visibility != "public" {
		t.Fatal("an authenticated reader could not inspect a public wiki space")
	}
	if private, err := service.AccessibleSpace(t.Context(), reader, spaceID); !errors.Is(err, wikipage.ErrSpace) || private.OwnerID != "" {
		t.Fatal("the space lookup returned metadata for an unauthorized private wiki")
	}
	const path = "/api/pages"
	f.call(401, "GET", path+"?space_id="+spaceID, "", "")
	f.call(400, "GET", path, ownerToken, "")
	for _, test := range []struct {
		method, route, body string
		issues              []validation.Issue
	}{
		{"POST", path, `{"space_id":"bad","parent_id":null,"slug":"BAD","title":null,"position":1.5,"is_published":null}`, []validation.Issue{
			{Field: "space_id", Message: "Invalid UUID", Code: "invalid_format"},
			{Field: "slug", Message: "Invalid string: must match pattern /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/", Code: "invalid_format"},
			{Field: "title", Message: "Invalid input: expected string, received null", Code: "invalid_type"},
			{Field: "position", Message: "Invalid input: expected int, received number", Code: "invalid_type"},
			{Field: "is_published", Message: "Invalid input: expected boolean, received null", Code: "invalid_type"},
		}},
		{"GET", path + "?space_id=bad&parent_id=one&parent_id=two&q=", "", []validation.Issue{
			{Field: "space_id", Message: "Invalid UUID", Code: "invalid_format"},
			{Field: "parent_id", Message: "Invalid input: expected string, received array", Code: "invalid_type"},
			{Field: "q", Message: "Too small: expected string to have >=1 characters", Code: "too_small"},
		}},
	} {
		response := f.call(400, test.method, test.route, ownerToken, test.body)
		var body struct {
			Error  string
			Errors []validation.Issue
		}
		if json.Unmarshal(response.Body.Bytes(), &body) != nil || body.Error != "Validation failed" || !reflect.DeepEqual(body.Errors, test.issues) {
			t.Fatalf("wiki validation returned a different shape or order: %s", response.Body.String())
		}
	}
	read := func(status int, method, uri, token, body string) wikipage.Page {
		t.Helper()
		var page wikipage.Page
		response := f.call(status, method, uri, token, body)
		if json.Unmarshal(response.Body.Bytes(), &page) != nil || !uuid.Valid(page.ID) {
			t.Fatalf("%s did not return a well-formed page: %s", method, response.Body)
		}
		return page
	}
	makePage := func(actor, space, title, extras string) wikipage.Page {
		t.Helper()
		body := `{"space_id":"` + space + `","title":"` + title + `"` + extras + `}`
		return read(201, "POST", path, actor, body)
	}
	parent := makePage(ownerToken, spaceID, "Go Root", `,"position":4`)
	child := makePage(ownerToken, spaceID, "Go Child", `,"parent_id":"`+parent.ID+`","body":"# Go docs","position":2`)
	public := makePage(ownerToken, publicID, "Go Public", "")
	foreign := makePage(readerToken, foreignID, "Go Foreign", "")
	if parent.Slug != "go-root" || parent.ParentID != nil || child.ParentID == nil || *child.ParentID != parent.ID || child.Body != "# Go docs" || child.IsPublished || child.CreatedAt == "" {
		t.Fatal("create did not preserve the expected JSON fields or defaults")
	}
	for _, tc := range []struct{ url, message string }{
		{path + "/" + parent.ID, "Page not found"}, {path + "/" + parent.ID + "/breadcrumbs", "Page not found"},
		{path + "/by-slug/" + spaceID + "/go-root", "Space not found"}, {path + "?space_id=" + spaceID, "Space not found"},
	} {
		w := f.call(404, "GET", tc.url, readerToken, "")
		if strings.TrimSpace(w.Body.String()) != `{"error":"`+tc.message+`"}` {
			t.Fatal("private wiki responses changed shape or exposed inaccessible details")
		}
	}
	read(200, "GET", path+"/"+public.ID, readerToken, "")
	read(200, "GET", path+"/by-slug/"+spaceID+"/go-child", ownerToken, "")
	f.call(404, "POST", path, readerToken, `{"space_id":"`+publicID+`","title":"Go denied"}`)
	f.call(404, "PUT", path+"/"+public.ID, readerToken, `{"body":"go-denied"}`)
	f.call(404, "DELETE", path+"/"+public.ID, readerToken, "")
	f.call(409, "POST", path, ownerToken, `{"space_id":"`+spaceID+`","title":"Go Root"}`)
	f.call(400, "POST", path, ownerToken, `{"space_id":"`+spaceID+`","title":"Go cross-space","parent_id":"`+foreign.ID+`"}`)
	f.call(400, "PUT", path+"/"+parent.ID, ownerToken, `{"parent_id":"`+child.ID+`"}`)
	f.call(400, "PUT", path+"/"+child.ID, ownerToken, `{"parent_id":"`+child.ID+`"}`)
	var trail []wikipage.Breadcrumb
	if json.Unmarshal(f.call(200, "GET", path+"/"+child.ID+"/breadcrumbs", ownerToken, "").Body.Bytes(), &trail) != nil || len(trail) != 2 || trail[0].ID != parent.ID || trail[1].ID != child.ID {
		t.Fatal("page breadcrumb order is not root to leaf")
	}
	pages := func(uri string, count int) []wikipage.Page {
		t.Helper()
		var rows []wikipage.Page
		if json.Unmarshal(f.call(200, "GET", uri, ownerToken, "").Body.Bytes(), &rows) != nil || len(rows) != count || rows == nil {
			t.Fatalf("wiki list %s did not return %d page rows", uri, count)
		}
		return rows
	}
	pages(path+"?space_id="+spaceID+"&is_published=true", 0)
	if got := pages(path+"?space_id="+spaceID+"&parent_id="+parent.ID, 1); got[0].ID != child.ID {
		t.Fatal("parent query crossed a page hierarchy")
	}
	if got := pages(path+"?space_id="+spaceID, 2); got[0].ID != child.ID {
		t.Fatal("wiki list did not order by page position")
	}
	update := read(200, "PUT", path+"/"+child.ID, ownerToken, `{"title":"Go Edited","body":"Edited Go docs","is_published":true}`)
	if update.Title != "Go Edited" || update.Body != "Edited Go docs" || !update.IsPublished || update.Slug != child.Slug {
		t.Fatal("partial page change did not retain the existing slug")
	}
	if got := pages(path+"?space_id="+spaceID+"&is_published=true", 1); got[0].ID != child.ID {
		t.Fatal("published filter retained an unpublished page")
	}
	if _, ok := index.documents[child.ID]; !ok || index.documents[child.ID].Fields["body"] != "Edited Go docs" {
		t.Fatal("optional search bond did not receive committed page metadata")
	}
	f.call(204, "DELETE", path+"/"+parent.ID, ownerToken, "")
	f.call(404, "GET", path+"/"+child.ID, ownerToken, "")
	read(200, "GET", path+"/"+foreign.ID, readerToken, "")
	if _, childIndexed := index.documents[child.ID]; childIndexed || len(index.documents) != 2 {
		t.Fatal("subtree deletion did not remove only its own search records")
	}
	count, err := service.Count(t.Context(), owner, spaceID)
	if count != 0 || err != nil {
		t.Fatal("subtree deletion left storage rows behind")
	}
	left := makePage(ownerToken, spaceID, "Go Left", "")
	right := makePage(ownerToken, spaceID, "Go Right", "")
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, pair := range [][2]string{{left.ID, right.ID}, {right.ID, left.ID}} {
		wg.Go(func() {
			_, err := service.Update(t.Context(), owner, pair[0], wikipage.Update{Parent: wikipage.Parent{Set: true, ID: &pair[1]}})
			results <- err
		})
	}
	wg.Wait()
	close(results)
	successes, rejected := 0, 0
	for err := range results {
		if err == nil {
			successes++
		} else if errors.Is(err, wikipage.ErrInput) {
			rejected++
		} else {
			t.Fatal(err)
		}
	}
	if successes != 1 || rejected != 1 {
		t.Fatal("two individually valid concurrent edits created a wiki cycle")
	}
	title := strings.Repeat("🧪", 255)
	unicodePage := read(201, "POST", path, ownerToken, fmt.Sprintf(`{"space_id":%q,"title":%q,"slug":"go-unicode","position":1.0}`, spaceID, title))
	if unicodePage.Title != title || unicodePage.Position != 1 {
		t.Fatal("wiki create did not preserve the reference length and integer semantics")
	}
	nullUpdate := f.call(400, "PUT", path+"/"+unicodePage.ID, ownerToken, `{"body":null}`)
	if !strings.Contains(nullUpdate.Body.String(), `"field":"body"`) || !strings.Contains(nullUpdate.Body.String(), `"code":"invalid_type"`) {
		t.Fatal("wiki update did not distinguish a null body field from omission")
	}
	index.mu.Lock()
	index.broken = true
	index.mu.Unlock()
	independent := makePage(ownerToken, spaceID, "Go page with an unavailable index", "")
	patched := read(200, "PUT", path+"/"+independent.ID, ownerToken, `{"body":"go-persisted despite search failure"}`)
	if patched.Body != "go-persisted despite search failure" {
		t.Fatal("a search provider failure changed the committed page update")
	}
	f.call(204, "DELETE", path+"/"+independent.ID, ownerToken, "")
	f.call(404, "GET", path+"/"+independent.ID, ownerToken, "")
}

type wikiTestIndex struct {
	mu        sync.Mutex
	documents map[string]search.Document
	broken    bool
}

func (s *wikiTestIndex) Index(_ context.Context, _ string, value search.Document) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.broken {
		panic("synthetic search provider failure")
	}
	s.documents[value.ID] = value
	return nil
}

func (s *wikiTestIndex) Delete(_ context.Context, _ string, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.broken {
		panic("synthetic search provider failure")
	}
	delete(s.documents, id)
	return nil
}

func TestWikiDeletionPreservesLegacyForeignPage(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-wiki-legacy.sqlite"))
	if err != nil {
		t.Fatal("could not initialize legacy wiki fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	ctx := t.Context()
	if _, err := pool.Exec(ctx, wikiPageSchema[0]); err != nil {
		t.Fatal(err)
	}
	legacyDDL := strings.Replace(wikiPageSchema[2], `FOREIGN KEY ("space_id", "parent_id") REFERENCES "wiki_pages" ("space_id", "id")`,
		`FOREIGN KEY ("parent_id") REFERENCES "wiki_pages" ("id")`, 1)
	if _, err := pool.Exec(ctx, legacyDDL); err != nil {
		t.Fatal(err)
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceWikiPage}})
	token, owner := f.signup("go-wiki-legacy-owner")
	foreignToken, reader := f.signup("go-wiki-legacy-reader")
	service, _ := bond.Get[*wikipage.Service](f.runtime.Registry(), wikipage.Category)
	spaceID, err := service.CreateSpace(ctx, owner, "Go private", "go-legacy-private", false)
	if err != nil {
		t.Fatal(err)
	}
	foreignID, err := service.CreateSpace(ctx, reader, "Go foreign", "go-legacy-foreign", false)
	if err != nil {
		t.Fatal(err)
	}
	root, err := service.Create(ctx, owner, wikipage.Create{SpaceID: spaceID, Title: "Go legacy root"})
	if err != nil {
		t.Fatal(err)
	}
	child := uuid.New()
	store := pool.(database.Stores).DataStore()
	if _, err := store.Create(ctx, "wiki_pages", database.Record{"id": child, "space_id": foreignID, "parent_id": root.ID, "slug": "go-legacy-child", "title": "Go foreign legacy child"}); err != nil {
		t.Fatal("legacy fixture could not insert a historical cross-space link")
	}
	f.call(204, "DELETE", "/api/pages/"+root.ID, token, "")
	var value wikipage.Page
	if json.Unmarshal(f.call(200, "GET", "/api/pages/"+child, foreignToken, "").Body.Bytes(), &value) != nil || value.ParentID != nil || value.SpaceID != foreignID {
		t.Fatal("recursive deletion crossed the space boundary of a legacy child")
	}
}
