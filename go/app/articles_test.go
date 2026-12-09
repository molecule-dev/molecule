package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	searchsqlite "github.com/molecule-dev/molecule/go/bonds/search/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/article"
)

func TestSQLiteArticlesHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-articles.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite article fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	articleHTTP(t, pool)
}

func TestPostgreSQLArticlesHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL article fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	articleHTTP(t, pool)
}

func TestSQLiteArticleSearchHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-article-search.sqlite"))
	if err != nil {
		t.Fatal("could not open the SQLite article search fixture")
	}
	articleSearchHTTP(t, pool)
}

func TestPostgreSQLArticleSearchHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open the PostgreSQL article search fixture")
	}
	articleSearchHTTP(t, pool)
}

func TestSQLiteArticleWireHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-article-wire.sqlite"))
	if err != nil {
		t.Fatal("could not open the SQLite article wire fixture")
	}
	articleWireHTTP(t, pool)
}

func TestPostgreSQLArticleWireHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open the PostgreSQL article wire fixture")
	}
	articleWireHTTP(t, pool)
}

func articleWireHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	const path = "/api/articles"
	var otherToken, ownerID string
	options := resource.HandlerOptions{
		MapRequest: func(r *http.Request) (resource.RequestMapping, error) {
			if r.URL.Path == path && r.Method == http.MethodPost {
				var input struct{ Entry json.RawMessage }
				if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
					return resource.RequestMapping{}, err
				}
				r.Body = io.NopCloser(bytes.NewReader(input.Entry))
				r.Header.Set("Authorization", "Bearer "+otherToken)
			}
			if strings.HasSuffix(r.URL.Path, "/favorite") && r.Method == http.MethodDelete {
				r.Method = http.MethodPost
			}
			if alias := r.URL.Query().Get("author"); alias != "" {
				if alias != "go-author-handle" {
					return resource.RequestMapping{Response: &resource.Response{StatusCode: 200, Body: article.Page{Data: []article.Article{}, Limit: 20}}}, nil
				}
				query := r.URL.Query()
				query.Set("authorId", ownerID)
				r.URL.RawQuery = query.Encode()
			}
			return resource.RequestMapping{}, nil
		},
		MapResponse: func(response resource.Response, r *http.Request) (resource.Response, error) {
			response.Headers = http.Header{"cache-control": []string{"public, max-age=120"}, "X-Go-Wire": []string{"mapped"}}
			switch body := response.Body.(type) {
			case article.Article:
				if r.URL.Query().Get("view") == "title" {
					response.Body = body.Title
				} else {
					response.Body = map[string]any{"entry": body}
				}
			case article.Page:
				response.Body = map[string]any{"entries": body.Data, "count": body.Total}
			case httpmiddleware.ErrorBody:
				response.Body = map[string]any{"failure": body}
			case nil:
				response.Body = "must stay out of a 204 response"
			}
			return response, nil
		},
	}
	f := newResourceFixture(t, Config{Database: pool, ArticleWire: options, Resources: []Resource{ResourceUser, ResourceArticle, ResourceReaction}})
	author, id := f.signup("go-article-wire-author")
	ownerID = id
	otherToken, _ = f.signup("go-article-wire-other")
	input := `{"entry":{"title":"Go Wire","body":"Go nested body","authorId":"go-spoofed"}}`
	if unauthorized := f.call(401, "POST", path, "", input); !strings.Contains(unauthorized.Body.String(), `"failure":{"error":"Unauthorized.","errorKey":"resource.error.unauthorized"}`) {
		t.Fatal("response mapping lost the unauthorized article error")
	}
	if invalid := f.call(400, "POST", path, author, `{"entry":{}}`); !strings.Contains(invalid.Body.String(), `"errorKey":"article.error.validationFailed"`) {
		t.Fatal("adapted article input skipped normal validation")
	}
	created := f.call(201, "POST", path, author, input)
	var envelope struct{ Entry article.Article }
	if json.Unmarshal(created.Body.Bytes(), &envelope) != nil || envelope.Entry.AuthorID != id || envelope.Entry.Body != "Go nested body" ||
		created.Header().Get("Cache-Control") != "no-store" || created.Header().Get("X-Go-Wire") != "mapped" {
		t.Fatal("article adaptation changed the verified actor or lost the projected response")
	}
	location := path + "/" + envelope.Entry.Slug
	if got := f.call(200, "GET", location+"?view=title", "", ""); got.Body.String() != `"Go Wire"` || !strings.HasPrefix(got.Header().Get("Content-Type"), "application/json") {
		t.Fatal("an article string projection did not retain JSON encoding")
	}
	if got := f.call(200, "GET", path+"?author=go-missing", "", ""); got.Body.String() != `{"count":0,"entries":[]}` {
		t.Fatal("an early article response lost its projection or leaked the unfiltered list")
	}
	if got := f.call(200, "GET", path+"?author=go-author-handle", "", ""); !strings.Contains(got.Body.String(), `"count":1`) {
		t.Fatal("mapped article filters did not reach the real list")
	}
	f.call(200, "POST", location+"/favorite", otherToken, "")
	if got := f.call(200, "DELETE", location+"/favorite", otherToken, ""); !strings.Contains(got.Body.String(), `"favorited":false`) {
		t.Fatal("request mapping changed the selected favorite operation")
	}
	if denied := f.call(403, "DELETE", location, otherToken, ""); !strings.Contains(denied.Body.String(), `"errorKey":"article.error.notAuthor"`) {
		t.Fatal("mapped article writes lost their author authorization")
	}
	if removed := f.call(204, "DELETE", location, author, ""); removed.Body.Len() != 0 {
		t.Fatal("an article 204 mapping emitted a body")
	}
}

func articleSearchHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	searchPool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-article-index.sqlite"))
	if err != nil {
		t.Fatal("could not open the isolated FTS index")
	}
	t.Cleanup(func() { _ = searchPool.Close() })
	index, err := searchsqlite.New(searchPool)
	if err != nil {
		t.Fatal("could not initialize SQLite FTS")
	}
	f := newResourceFixture(t, Config{Database: pool, Search: index, Resources: []Resource{ResourceUser, ResourceArticle}})
	owner, _ := f.signup("go-article-search-owner")
	reader, _ := f.signup("go-article-search-reader")
	const collection = "/api/articles"
	page := func(query, token string) article.Page {
		t.Helper()
		var result article.Page
		if json.Unmarshal(f.call(200, "GET", collection+"?"+query, token, "").Body.Bytes(), &result) != nil || result.Data == nil {
			t.Fatal("article search did not return its canonical page")
		}
		return result
	}
	var draft article.Article
	created := f.call(201, "POST", collection, owner, `{"title":"Go fixture lantern","body":"go private lantern notes","status":"draft"}`)
	if json.Unmarshal(created.Body.Bytes(), &draft) != nil || draft.ID == "" {
		t.Fatal("draft article was not created")
	}
	location := collection + "/" + draft.Slug
	if page("q=lantern", reader).Total != 0 || page("q=private+lantern&status=draft", owner).Total != 1 {
		t.Fatal("draft search escaped its authoritative database scope")
	}
	if value, err := index.Get(t.Context(), "articles", draft.ID); err != nil || value != nil {
		t.Fatal("a private draft entered the public search index")
	}
	f.call(200, "PUT", location, owner, `{"body":"go brightly painted lantern","status":"published"}`)
	if result := page("q=lantern+brightly", reader); result.Total != 1 || result.Data[0].ID != draft.ID {
		t.Fatal("bonded search did not resolve nonadjacent, reordered full-text terms")
	}
	if value, err := index.Get(t.Context(), "articles", draft.ID); err != nil || value["body"] != "go brightly painted lantern" {
		t.Fatal("the optional search index did not reflect the committed publication")
	}
	f.call(200, "PUT", location, owner, `{"body":"go cedar fiber"}`)
	if page("q=lantern+brightly", reader).Total != 0 || page("q=fiber+cedar", reader).Total != 1 {
		t.Fatal("search retained stale public article content across an update")
	}
	f.call(200, "PUT", location, owner, `{"status":"draft"}`)
	if value, err := index.Get(t.Context(), "articles", draft.ID); err != nil || value != nil || page("q=cedar", reader).Total != 0 {
		t.Fatal("unpublishing did not remove the article from public search")
	}
	f.call(200, "PUT", location, owner, `{"status":"published"}`)
	f.call(204, "DELETE", location, owner, "")
	if value, err := index.Get(t.Context(), "articles", draft.ID); err != nil || value != nil || page("q=cedar", reader).Total != 0 {
		t.Fatal("deletion left a public search record")
	}
}

func articleHTTP(t *testing.T, pool database.Pool) {
	const path = "/api/articles"
	for _, statement := range []string{
		`CREATE TABLE "articles" ("id" UUID PRIMARY KEY, "slug" VARCHAR(255) NOT NULL UNIQUE, "title" VARCHAR(300) NOT NULL, "description" TEXT NOT NULL DEFAULT '', "body" TEXT NOT NULL, "tagList" TEXT NOT NULL DEFAULT '[]', "authorId" UUID NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL)`,
		`CREATE TABLE "article_tags" ("id" UUID PRIMARY KEY, "articleId" UUID NOT NULL REFERENCES "articles" ("id") ON DELETE CASCADE, "tag" VARCHAR(100) NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, UNIQUE ("articleId", "tag"))`,
	} {
		if _, err := pool.Exec(t.Context(), statement); err != nil {
			t.Fatal("could not set up legacy article tables")
		}
	}
	legacyID := uuid.New()
	if _, err := pool.Exec(t.Context(), `INSERT INTO "articles" ("id", "slug", "title", "body", "authorId", "createdAt", "updatedAt") VALUES ($1,'go-legacy','Go Legacy','Go legacy',$2,'2024-01-19T16:30:25Z','2024-01-19T16:30:25Z')`, legacyID, uuid.New()); err != nil {
		t.Fatal("could not seed legacy article")
	}
	cfg := Config{Database: pool, Resources: []Resource{ResourceUser, ResourceArticle, ResourceFollow, ResourceReaction, ResourceComment}}
	f := newResourceFixture(t, cfg)
	author, authorID := f.signup("go-article-author")
	reader, readerID := f.signup("go-article-reader")
	store := pool.(database.Stores).DataStore()
	articles := article.New(store.(database.TransactionalDataStore), article.Options{Follows: true, Comments: true, Reactions: true})
	decode := func(payload []byte) article.Article {
		t.Helper()
		var entry article.Article
		if json.Unmarshal(payload, &entry) != nil || !isID(entry.ID) || entry.TagList == nil {
			t.Fatal("article response did not follow its public shape")
		}
		return entry
	}
	page := func(path, token string) article.Page {
		t.Helper()
		var result article.Page
		if json.Unmarshal(f.call(200, "GET", path, token, "").Body.Bytes(), &result) != nil || result.Data == nil {
			t.Fatal("article listing did not return a page")
		}
		return result
	}
	if got := decode(f.call(200, "GET", path+"/go-legacy", "", "").Body.Bytes()); got.Status != article.Published || got.PublishedAt == nil || *got.PublishedAt != got.CreatedAt {
		t.Fatal("legacy rows were made private or lost timestamp fallback")
	}
	if got, err := articles.ReadByID(t.Context(), strings.ToUpper(legacyID), ""); err != nil || got.ID != legacyID || got.Slug != "go-legacy" {
		t.Fatalf("the stable identifier did not resolve an existing public article: %v", err)
	}
	invalid := func(method, url, request, want string) {
		t.Helper()
		var failure struct {
			Error, ErrorKey string
		}
		if json.Unmarshal(f.call(400, method, url, author, request).Body.Bytes(), &failure) != nil ||
			failure.ErrorKey != "article.error.validationFailed" || failure.Error != want {
			t.Fatalf("article validation did not match the source error shape: %+v", failure)
		}
	}
	f.call(401, "POST", path, "", `{"title":"Go denied","body":"Go body"}`)
	invalid("POST", path, `{}`, "title: Invalid input: expected string, received undefined, body: Invalid input: expected string, received undefined")
	invalid("POST", path, `null`, ": Invalid input: expected object, received null")
	invalid("POST", path, `{"metadata":[],"status":0,"tagList":[null," "],"body":false,"description":3,"title":" "}`,
		`title: Too small: expected string to have >=1 characters, description: Invalid input: expected string, received number, body: Invalid input: expected string, received boolean, tagList.0: Invalid input: expected string, received null, tagList.1: Too small: expected string to have >=1 characters, status: Invalid option: expected one of "draft"|"published", metadata: Invalid input: expected record, received array`)
	invalid("GET", path+"?status=unknown", "", `: Invalid option: expected one of "draft"|"published"|"all"`)
	if result := page(path+"?status=draft&status=unknown&limit=0junk", ""); result.Total != 1 || result.Limit != 1 {
		t.Fatal("repeated status or numeric-prefix pagination did not match the article contract")
	}
	longTitle := strings.Repeat("😀", 300)
	metadataText := strings.Repeat("<", 10000)
	unicodeEntry := decode(f.call(201, "POST", path, author, `{"title":"`+longTitle+`","body":"\ufeffGo Unicode text\ufeff",`+
		`"status":"draft","tagList":["\ufeffgo-tag\ufeff"],"metadata":{"text":"`+metadataText+`"},"preserveSlug":0}`).Body.Bytes())
	if unicodeEntry.Title != longTitle || unicodeEntry.Body != "Go Unicode text" || !slices.Equal(unicodeEntry.TagList, []string{"go-tag"}) ||
		unicodeEntry.Metadata["text"] != metadataText {
		t.Fatal("Unicode normalization, JavaScript metadata size, or unknown-field stripping changed")
	}
	f.call(204, "DELETE", path+"/"+unicodeEntry.Slug, author, "")
	draft := decode(f.call(201, "POST", path, author, `{"title":" Feed ","body":" A go-draft ","status":"draft","tagList":["go-secret"],"metadata":{"label":"go-meta"}}`).Body.Bytes())
	if draft.Slug != "feed-2" || draft.AuthorID != authorID || draft.Author == nil || draft.Author.ID != authorID || draft.PublishedAt != nil || draft.Body != "A go-draft" || draft.Metadata["label"] != "go-meta" {
		t.Fatal("draft creation lost timestamp, identity, slug reservation or metadata")
	}
	draftPath := path + "/" + draft.Slug
	invalid("PUT", draftPath, `{"metadata":null,"preserveSlug":0,"status":"go-invalid"}`,
		`status: Invalid option: expected one of "draft"|"published", preserveSlug: Invalid input, metadata: Invalid input: expected record, received null`)
	f.call(404, "GET", draftPath, "", "")
	f.call(404, "PUT", draftPath, reader, `{"body":"go-forbidden"}`)
	f.call(404, "DELETE", draftPath, reader, "")
	f.call(404, "POST", draftPath+"/favorite", author, "")
	f.call(404, "POST", "/api/article/"+draft.ID+"/comments", reader, `{"body":"Go blocked"}`)
	if got, err := articles.ReadByID(t.Context(), draft.ID, authorID); err != nil || got.ID != draft.ID {
		t.Fatalf("the article author could not read their draft by immutable identifier: %v", err)
	}
	for _, view := range []string{"", readerID} {
		if _, err := articles.ReadByID(t.Context(), draft.ID, view); !errors.Is(err, article.ErrNotFound) {
			t.Fatal("lookup by immutable identifier disclosed a draft")
		}
	}
	if page(path+"?status=draft", "").Total != 0 || page(path+"?status=all&authorId="+authorID, reader).Total != 0 || page(path+"?status=draft", author).Total != 1 {
		t.Fatal("article listing leaked a draft or hid it from its author")
	}
	if tags := f.call(200, "GET", path+"/tags", "", "").Body.String(); strings.Contains(tags, "go-secret") {
		t.Fatal("public tags disclosed a draft")
	}
	published := f.call(200, "PUT", draftPath, author, `{"title":"Go Public Article","body":"Go body with LITERAL%_match","status":"published","tagList":["go-two", "go-one", " go-two "]}`)
	entry := decode(published.Body.Bytes())
	if entry.ID != draft.ID || entry.Slug != "go-public-article" || !slices.Equal(entry.TagList, []string{"go-two", "go-one"}) || entry.PublishedAt == nil || entry.UpdatedAt <= draft.UpdatedAt {
		t.Fatal("publication lost ownership, tag order, slug or date")
	}
	for _, key := range []string{`"email"`, `"oauthId"`, `"passwordHash"`} {
		if strings.Contains(published.Body.String(), key) {
			t.Fatal("public article profile disclosed a private field")
		}
	}
	if got := page(path+"?q=literal%25_match&tag=go-one&author="+authorID+"&limit=0", ""); got.Total != 1 || got.Limit != 1 || got.Data[0].ID != entry.ID {
		t.Fatal("article combined filters or literal search failed")
	}
	if got := page(path+"?q=literalZmatch", ""); got.Total != 0 {
		t.Fatal("literal search produced a false match")
	}
	public := path + "/" + entry.Slug
	f.call(403, "PUT", public, reader, `{"title":"Go unauthorized"}`)
	f.call(403, "DELETE", public, reader, "")
	f.call(401, "GET", path+"/feed", "", "")
	f.call(201, "POST", "/api/follow/user/"+authorID, reader, "")
	if got := page(path+"/feed", reader); got.Total != 1 || got.Data[0].ID != entry.ID {
		t.Fatal("feed did not resolve the followed user identity")
	}
	for range 2 {
		favorite := decode(f.call(200, "POST", public+"/favorite", reader, "").Body.Bytes())
		if favorite.FavoritesCount != 1 || !favorite.Favorited {
			t.Fatal("favoriting twice changed the count or lost the viewer")
		}
	}
	if got := page(path+"?favoritedBy="+readerID, ""); got.Total != 1 || got.Data[0].Favorited {
		t.Fatal("favoritedBy filter or anonymous viewer state did not match")
	}
	commentPath := "/api/article/" + entry.Slug + "/comments"
	f.call(201, "POST", commentPath, reader, `{"body":"Go comment via current slug"}`)
	legacyComment := uuid.New()
	if _, err := pool.Exec(t.Context(), `INSERT INTO "comments" ("id", "resourceType", "resourceId", "body", "createdAt", "updatedAt")
		VALUES ($1, 'article', $2, 'Go legacy comment', '2024-01-19T16:30:25Z', '2024-01-19T16:30:25Z')`, legacyComment, entry.Slug); err != nil {
		t.Fatal("could not seed legacy comment attached by slug")
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO "reactions" ("id", "resourceType", "resourceId", "userId", "type", "createdAt", "updatedAt")
		VALUES ($1, 'article', $2, $3, 'favorite', '2024-01-19T16:30:25Z', '2024-01-19T16:30:25Z')`, uuid.New(), entry.Slug, readerID); err != nil {
		t.Fatal("could not seed duplicate legacy favorite attached by slug")
	}
	f = newResourceFixture(t, cfg)
	if got := decode(f.call(200, "GET", public, reader, "").Body.Bytes()); got.FavoritesCount != 1 || !got.Favorited {
		t.Fatal("legacy slug migration duplicated the same viewer's favorite")
	}
	renamed := decode(f.call(200, "PUT", public, author, `{"title":"Go new article permalink"}`).Body.Bytes())
	if got, err := articles.ReadByID(t.Context(), entry.ID, readerID); err != nil || got.Slug != renamed.Slug || !got.Favorited {
		t.Fatalf("the immutable identifier lost the article or viewer state after renaming: %v", err)
	}
	f.call(404, "GET", commentPath, "", "")
	attachedPath := "/api/article/" + renamed.Slug + "/comments"
	if !strings.Contains(f.call(200, "GET", attachedPath, "", "").Body.String(), "Go comment via current slug") {
		t.Fatal("changing the permalink orphaned its comments")
	}
	if !strings.Contains(f.call(200, "GET", "/api/comments/"+legacyComment, "", "").Body.String(), "Go legacy comment") {
		t.Fatal("changing the permalink orphaned a migrated comment")
	}
	public = path + "/" + renamed.Slug
	stable := decode(f.call(200, "PUT", public, author, `{"title":"Go front page","preserveSlug":"published"}`).Body.Bytes())
	if stable.Slug != renamed.Slug {
		t.Fatal("a published permalink changed despite the preservation policy")
	}
	for range 2 {
		favorite := decode(f.call(200, "DELETE", public+"/favorite", reader, "").Body.Bytes())
		if favorite.FavoritesCount != 0 || favorite.Favorited {
			t.Fatal("removing a favorite twice left a stale association")
		}
	}
	f.call(200, "POST", public+"/favorite", reader, "")
	f.call(204, "DELETE", public, author, "")
	f.call(404, "GET", public, "", "")
	f.call(404, "GET", attachedPath, "", "")
	for _, table := range []string{"article_tags", "comments", "reactions"} {
		if count, err := store.Count(t.Context(), table, nil); err != nil || count != 0 {
			t.Fatalf("article deletion left rows in %s", table)
		}
	}
	var wg sync.WaitGroup
	for range 3 {
		wg.Go(func() {
			f.call(201, "POST", path, author, `{"title":"Go duplicated title","body":"Go concurrent slug"}`)
		})
	}
	wg.Wait()
	entries := page(path+"?q=Go+duplicated+title", "")
	if entries.Total != 3 || entries.Data[0].CreatedAt <= entries.Data[1].CreatedAt || entries.Data[1].CreatedAt <= entries.Data[2].CreatedAt {
		t.Fatal("concurrent creation failed to produce distinct, ordered entries")
	}
	for i, item := range entries.Data {
		want := "go-duplicated-title"
		if n := len(entries.Data) - i; n > 1 {
			want = fmt.Sprintf("%s-%d", want, n)
		}
		if item.Slug != want {
			t.Fatal("concurrent creation failed to assign stable unique slugs")
		}
	}
}
