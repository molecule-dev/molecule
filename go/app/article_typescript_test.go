package app

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/article"
)

func TestPublishedArticlesAndReactionsSharePostgreSQL(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_ARTICLE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript article and reaction providers")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript article fixture")
	}
	for _, origin := range []string{"typescript-schema", "go-schema"} {
		t.Run(origin, func(t *testing.T) { verifyPublishedArticle(t, reference, origin == "typescript-schema") })
	}
}

func verifyPublishedArticle(t *testing.T, reference string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated article database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		for _, setup := range [][2]string{{"api-resource-article", "articles.sql"}, {"api-resource-reaction", "reactions.sql"}} {
			schema, err := os.ReadFile(filepath.Join(reference, "node_modules", "@molecule", setup[0], "src", "__setup__", setup[1]))
			if err != nil {
				t.Fatal("could not read the published article schema")
			}
			if _, err := pool.Exec(t.Context(), string(schema)); err != nil {
				t.Fatal("could not initialize the published article schema")
			}
		}
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceArticle, ResourceReaction, ResourceFollow}})
	owner, ownerID := f.signup("go-article-mixed-owner")
	reader, readerID := f.signup("go-article-mixed-reader")
	f.call(201, "POST", "/api/follow/user/"+ownerID, reader, "")
	const route = "/api/articles"
	response := f.call(201, "POST", route, owner, `{"title":"Go Shared Draft","body":"go-markdown","description":"go-preview","status":"draft","tagList":["go-second","go-first","go-second"]}`)
	var original article.Article
	if json.Unmarshal(response.Body.Bytes(), &original) != nil || !isID(original.ID) || original.Author == nil {
		t.Fatal("could not create the Go article and its owner projection")
	}
	path := route + "/" + original.Slug
	f.call(404, "GET", path, reader, "")
	profile, err := json.Marshal(original.Author)
	if err != nil {
		t.Fatal(err)
	}
	const script = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {allTags, createArticle, getArticleBySlug, getFeed, listArticles, registerArticleResourceAccess, setFavorite, updateArticle} from '@molecule/api-resource-article';
const [owner,reader,slug,id] = process.argv.slice(1);
const profile = JSON.parse(readFileSync(0));
globalThis[Symbol.for('@molecule/api-resource/public-profiles')] = async ids => new Map(ids.includes(owner) ? [[owner,profile]] : []);
const pool=createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
registerArticleResourceAccess();
try {
  const draft = await getArticleBySlug(slug,owner);
  assert.equal(draft.id,id);
  assert.deepEqual(draft.tagList,['go-second','go-first']);
  assert.equal(await getArticleBySlug(slug,reader),null);
  assert.equal((await updateArticle(slug,reader,{title:'go-forged'})).status,'not_found');
  assert.equal(await setFavorite(slug,reader,true),null);
  const published = await updateArticle(slug,owner,{status:'published',metadata:{visibility:'go-published'}});
  assert.equal(published.status,'ok');
  assert.equal((await updateArticle(slug,reader,{title:'go-forged'})).status,'forbidden');
  assert.equal((await setFavorite(slug,reader,true)).favoritesCount,1);
  const goShared = await setFavorite(slug,reader,true);
  assert.equal(goShared.favorited,true);
  assert.equal(goShared.favoritesCount,1);
  const next = await createArticle(owner,{title:'Go Shared Draft',body:'go-published-markdown',tagList:['go-first','go-third']});
  assert.equal(next.slug,slug+'-2');
  const created = await setFavorite(next.slug,reader,true);
  assert.equal(created.favoritesCount,1);
  const page = await listArticles({viewerId:reader,favoritedBy:reader});
  assert.equal(page.total,2);
  assert.deepEqual(page.data.map(value=>value.id),[created.id,id]);
  const feed = await getFeed(reader,{limit:1,offset:1});
  assert.equal(feed.total,2);
  assert.deepEqual(feed.data.map(value=>value.id),[id]);
  const search = await listArticles({viewerId:reader,q:'go-published-markdown',limit:1});
  assert.deepEqual(search.data.map(value=>value.id),[created.id]);
  const tags=await allTags();
  process.stdout.write(JSON.stringify({draft,goShared,created,feed,search,tags}));
} finally { await pool.end(); }
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, ownerID, readerID, original.Slug, original.ID)
	command.Dir, command.Stdin = reference, bytes.NewReader(profile)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	var result struct {
		Draft, GoShared, Created, Feed, Search map[string]any
		Tags                                   []map[string]any
	}
	if err != nil || json.Unmarshal(output, &result) != nil || len(result.Tags) == 0 {
		t.Fatal("the published article service did not finish the shared PostgreSQL fixture")
	}
	match := func(body []byte, expected map[string]any, operation string) {
		t.Helper()
		var got map[string]any
		if json.Unmarshal(body, &got) != nil || !reflect.DeepEqual(got, expected) {
			t.Fatalf("Go and TypeScript article response differed after %s", operation)
		}
	}
	match(response.Body.Bytes(), result.Draft, "reading the Go draft")
	match(f.call(200, "GET", path, reader, "").Body.Bytes(), result.GoShared, "publication and favoriting in TypeScript")
	createdSlug, _ := result.Created["slug"].(string)
	if createdSlug == "" {
		t.Fatal("TypeScript did not return its new article slug")
	}
	createdPath := route + "/" + createdSlug
	match(f.call(200, "GET", createdPath, reader, "").Body.Bytes(), result.Created, "creating and favoriting in TypeScript")
	match(f.call(200, "GET", route+"/feed?limit=1&offset=1", reader, "").Body.Bytes(), result.Feed, "the followed feed")
	match(f.call(200, "GET", route+"?q=go-published-markdown&limit=1", reader, "").Body.Bytes(), result.Search, "the database search")
	var tags []map[string]any
	if json.Unmarshal(f.call(200, "GET", route+"/tags", "", "").Body.Bytes(), &tags) != nil || !reflect.DeepEqual(tags, result.Tags) {
		t.Fatal("Go and TypeScript aggregated the shared tags differently")
	}
	var edited article.Article
	if json.Unmarshal(f.call(200, "PUT", createdPath, owner, `{"title":"Go renamed","preserveSlug":"published"}`).Body.Bytes(), &edited) != nil || edited.Slug != createdSlug {
		t.Fatal("Go did not preserve the published TypeScript permalink")
	}
	f.call(204, "DELETE", createdPath, owner, "")
	for _, query := range []string{
		`SELECT id FROM article_tags WHERE "articleId"=$1`, `SELECT id FROM reactions WHERE "resourceType"='article' AND "resourceId"=$1`,
	} {
		rows, err := pool.Query(t.Context(), query, edited.ID)
		if err != nil || len(rows.Values) != 0 {
			t.Fatal("Go did not remove the TypeScript article's tags and favorites")
		}
	}
}
