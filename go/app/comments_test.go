package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/comment"
)

func TestSQLiteCommentsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-comments.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite comment fixture")
	}
	commentHTTP(t, pool)
}

func TestPostgreSQLCommentsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL comment fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	commentHTTP(t, pool)
}

func TestSQLiteGuestCommentsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-guest-comments.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite comment fixture")
	}
	guestCommentsHTTP(t, pool)
}

func TestPostgreSQLGuestCommentsHTTP(t *testing.T) {
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open PostgreSQL comment fixture")
	}
	fixture, ids := guestCommentsHTTP(t, pool)
	if reference := os.Getenv("MOLECULE_TEST_COMMENT_NODE_DIR"); reference != "" {
		checkPublishedGuestCommentScaffold(t, reference, dsn, fixture, ids)
	}
}

type guestCommentIDs struct {
	Guest, Account, FirstReply, SecondReply string
}

const guestCommentPath = "/api/go-guest-post/go-public%2Fgo-note/comments"

func guestCommentsHTTP(t *testing.T, pool database.Pool) (resourceFixture, guestCommentIDs) {
	t.Helper()
	const path = guestCommentPath
	const direct = "/api/comments/"
	var ticks atomic.Int64
	base := time.Now().UTC()
	fixture := newResourceFixture(t, Config{
		Database: pool, Resources: []Resource{ResourceUser, ResourceComment}, AllowGuestComments: true,
		Clock: func() time.Time { return base.Add(time.Duration(ticks.Add(1)) * time.Millisecond) },
		ResourceAccess: map[string]resource.AccessPolicy{
			"go-guest-post": func(_ context.Context, _ database.DataStore, req resource.AccessRequest) (bool, error) {
				return req.ResourceID == "go-public/go-note" && (req.Action == resource.Read || req.Action == resource.Create), nil
			},
		},
	})
	token, account := fixture.signup("go-guest-comment-account")
	if failure := fixture.call(400, "POST", path, "", `{"body":"Go nameless comment"}`).Body.String(); !strings.Contains(failure, `"error":"authorName: Name is required"`) || !strings.Contains(failure, `"errorKey":"comment.error.validationFailed"`) {
		t.Fatal("missing guest author did not return the scaffold validation error")
	}
	fixture.call(404, "POST", "/api/go-unregistered/go-private/comments", "", `{"body":"Go denied guest","authorName":"Go guest"}`)
	fixture.call(401, "POST", path, "go-invalid-credential", `{"body":"Go rejected credential","authorName":"Go guest"}`)
	create := func(token, payload string) comment.Comment {
		t.Helper()
		var result comment.Comment
		if err := json.Unmarshal(fixture.call(201, "POST", path, token, payload).Body.Bytes(), &result); err != nil || result.ID == "" || result.Number == nil {
			t.Fatal("the comment could not be read back as a numbered resource")
		}
		return result
	}
	guest := create("", fmt.Sprintf(`{"body":"Go first","authorName":"  Go guest  ","userId":%q}`, account))
	if guest.UserID != nil || guest.Author != nil || guest.AuthorName == nil || *guest.AuthorName != "Go guest" || guest.ResourceID != "go-public/go-note" {
		t.Fatal("the guest comment used an impersonated user or the wrong parent")
	}
	signed := create(token, `{"body":"Go second","authorName":"Go spoofed name"}`)
	if signed.UserID == nil || *signed.UserID != account || signed.AuthorName != nil || signed.Author == nil {
		t.Fatal("the signed-in author could be replaced by guest metadata")
	}
	list := func(endpoint string, ids ...string) {
		t.Helper()
		var result comment.Page
		if err := json.Unmarshal(fixture.call(200, "GET", endpoint, "", "").Body.Bytes(), &result); err != nil || len(result.Data) != len(ids) {
			t.Fatal("comment ordering returned an invalid page")
		}
		for index, id := range ids {
			if result.Data[index].ID != id {
				t.Fatalf("comment ordering did not match the request at position %d", index)
			}
		}
	}
	list(path+"?order=asc", guest.ID, signed.ID)
	list(path+"?order=desc", signed.ID, guest.ID)
	list(path+"?order=invalid", signed.ID, guest.ID)
	list(path+"?order=desc&limit=1&offset=1", guest.ID)
	first := create("", fmt.Sprintf(`{"body":"Go first reply","authorName":"Go guest","parentId":%q}`, guest.ID))
	second := create(token, fmt.Sprintf(`{"body":"Go second reply","parentId":%q}`, guest.ID))
	list(direct+guest.ID+"/replies", first.ID, second.ID)
	list(direct+guest.ID+"/replies?order=desc", second.ID, first.ID)
	fixture.call(401, "PUT", direct+guest.ID, "", `{"body":"Go unauthorized edit"}`)
	fixture.call(401, "DELETE", direct+guest.ID, "", "")
	return fixture, guestCommentIDs{Guest: guest.ID, Account: signed.ID, FirstReply: first.ID, SecondReply: second.ID}
}

func commentHTTP(t *testing.T, pool database.Pool) {
	const direct = "/api/comments/"
	const public = "/api/go-post/go-public/comments"
	const different = "/api/go-post/go-different/comments"
	const missing = "/api/go-missing/go-other/comments"
	var moderator string
	userParent := func(_ context.Context, _ database.DataStore, req resource.AccessRequest) (bool, error) {
		return req.ResourceID == moderator && (req.Action == resource.Read || req.ViewerID != ""), nil
	}
	policies := map[string]resource.AccessPolicy{
		"go-post": func(_ context.Context, _ database.DataStore, req resource.AccessRequest) (bool, error) {
			if req.ResourceID != "go-public" && req.ResourceID != "go-different" {
				return false, nil
			}
			return req.Action != resource.Moderate || req.ViewerID == moderator, nil
		},
		"go-private-post": func(_ context.Context, _ database.DataStore, req resource.AccessRequest) (bool, error) {
			return req.ResourceID == "go-private" && req.ViewerID == moderator, nil
		},
		"user":  userParent,
		"users": userParent,
	}
	f := newResourceFixture(t, Config{Database: pool, ResourceAccess: policies, Resources: []Resource{ResourceUser, ResourceComment}})
	owner, ownerID := f.signup("go-comment-owner")
	outsider, foreignID := f.signup("go-comment-foreign")
	moderator = ownerID
	f.call(401, "POST", public, "", `{"body":"Go guest attempt","authorName":"Go guest"}`)
	f.call(404, "GET", missing, "", "")
	f.call(404, "GET", missing+"/count", "", "")
	f.call(400, "POST", public, owner, `{"body":"  "}`)
	f.call(400, "POST", public, owner, `{"body":"Go invalid reply","parentId":"go-invalid"}`)
	read := func(data []byte) comment.Comment {
		t.Helper()
		var entry comment.Comment
		if json.Unmarshal(data, &entry) != nil || !isID(entry.ID) || entry.CreatedAt == "" {
			t.Fatal("response did not return the canonical comment shape")
		}
		return entry
	}
	root := read(f.call(201, "POST", public, owner, `{"body":"\uFEFF Go comment \uFEFF","authorName":"Go spoofed public name"}`).Body.Bytes())
	if root.Number == nil || *root.Number != 1 || root.Body != "Go comment" || root.ParentID != nil || root.AuthorName != nil ||
		root.Author == nil || root.Author.ID != ownerID || root.UserID == nil || *root.UserID != ownerID {
		t.Fatal("authenticated creation did not normalize body, use the public profile and allocate a number")
	}
	raw := f.call(200, "GET", direct+root.ID, "", "").Body.String()
	for _, key := range []string{`"email"`, `"oauthId"`, `"number"`, `"passwordHash"`} {
		if strings.Contains(raw, key) {
			t.Fatal("single-comment response exposed private fields or list-only numbering metadata")
		}
	}
	changed := read(f.call(200, "PUT", direct+root.ID, owner, `{"body":"Go edited"}`).Body.Bytes())
	if changed.Body != "Go edited" || changed.EditedAt == nil || changed.UpdatedAt <= root.UpdatedAt {
		t.Fatal("edit did not retain identity and increase the updated timestamp")
	}
	f.call(404, "PUT", direct+root.ID, outsider, `{"body":"Go unauthorized"}`)
	f.call(404, "DELETE", direct+root.ID, outsider, "")
	input := fmt.Sprintf(`{"body":"Go reply","parentId":%q}`, root.ID)
	f.call(404, "POST", different, outsider, input)
	reply := read(f.call(201, "POST", public, outsider, input).Body.Bytes())
	if reply.Number == nil || *reply.Number != 2 || reply.ParentID == nil || *reply.ParentID != root.ID || reply.Author == nil || reply.Author.ID != foreignID {
		t.Fatal("reply did not carry its parent scope, owner and sequence")
	}
	var page comment.Page
	if json.Unmarshal(f.call(200, "GET", public+"?limit=1", "", "").Body.Bytes(), &page) != nil || page.Total != 1 ||
		page.Limit != 1 || len(page.Data) != 1 || page.Data[0].Number == nil || *page.Data[0].Number != 1 {
		t.Fatal("top-level listing conflated replies or omitted its stable number")
	}
	if json.Unmarshal(f.call(200, "GET", direct+root.ID+"/replies", "", "").Body.Bytes(), &page) != nil || page.Total != 1 ||
		len(page.Data) != 1 || page.Data[0].ID != reply.ID || page.Data[0].Number == nil || *page.Data[0].Number != 2 {
		t.Fatal("reply listing did not include the expected page and numbering")
	}
	if body := f.call(200, "GET", public+"/count", "", "").Body.String(); !strings.Contains(body, `"count":2`) {
		t.Fatal("count omitted replies")
	}
	f.call(204, "DELETE", direct+root.ID, owner, "")
	f.call(404, "GET", direct+reply.ID, "", "")
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	svc := comment.New(store, resource.NewAccess(policies), true, nil)
	const numberTable = "comment_numbers"
	if count, err := store.Count(t.Context(), numberTable, nil); err != nil || count != 0 {
		t.Fatal("cascade deletion left orphaned numbered replies")
	}
	guestName := "Go guest"
	access := resource.AccessRequest{ResourceType: "go-post", ResourceID: "go-public"}
	guest, err := svc.Create(t.Context(), access, comment.Create{Body: "Go allowed by app policy", AuthorName: &guestName})
	if err != nil || guest.UserID != nil || guest.AuthorName == nil || *guest.AuthorName != guestName || guest.Number == nil || *guest.Number != 3 {
		t.Fatal("guest creation reused a number or ignored its explicit access policy")
	}
	if got, err := svc.ByNumber(t.Context(), "", *guest.Number); err != nil || got.ID != guest.ID || got.Author != nil {
		t.Fatal("number lookup did not return the accessible guest comment")
	}
	if numbers, err := svc.Numbers(t.Context(), "", []string{guest.ID, guest.ID, root.ID}); err != nil ||
		len(numbers) != 1 || numbers[guest.ID] != *guest.Number {
		t.Fatal("batch numbering leaked deleted comments or lost the accessible guest number")
	}
	f.call(404, "DELETE", direct+guest.ID, outsider, "")
	f.call(204, "DELETE", direct+guest.ID, owner, "")
	f.call(404, "GET", direct+guest.ID, "", "")

	legacy := uuid.New()
	now := time.Now().UTC()
	if _, err := store.Create(t.Context(), "comments", database.Record{"id": legacy, "resourceType": "go-post", "resourceId": "go-public",
		"userId": ownerID, "body": "Go unnumbered import", "createdAt": now, "updatedAt": now}); err != nil {
		t.Fatal("legacy fixture could not be seeded")
	}
	if val, err := svc.List(t.Context(), access, 10, 0); err != nil || len(val.Data) != 1 || val.Data[0].Number != nil {
		t.Fatal("identifying an unnumbered import mutated its records or produced a fabricated number")
	}
	if numbers, err := svc.Numbers(t.Context(), "", []string{legacy}); err != nil || len(numbers) != 0 {
		t.Fatal("bulk lookup assigned a number to an unnumbered import")
	}
	if _, err := svc.Number(t.Context(), foreignID, legacy); !errors.Is(err, comment.ErrNotFound) {
		t.Fatal("an unrelated user allocated the legacy record's number")
	}
	assigned, err := svc.Number(t.Context(), ownerID, legacy)
	if err != nil || assigned != 4 {
		t.Fatal("legacy numbering did not preserve the monotonic sequence")
	}
	if again, err := svc.Number(t.Context(), ownerID, legacy); err != nil || again != assigned {
		t.Fatal("numbering the same import twice changed the published identity")
	}

	const workers = 8
	var wg sync.WaitGroup
	allocated := make(chan int64, workers)
	for i := range workers {
		wg.Go(func() {
			actor := []string{ownerID, foreignID}[i%2]
			result, err := svc.Create(t.Context(), resource.AccessRequest{ResourceType: "go-post", ResourceID: "go-public", ViewerID: actor},
				comment.Create{Body: fmt.Sprintf("Go concurrent comment %d", i)})
			if err != nil || result.Number == nil {
				t.Error("could not number a concurrent comment")
				return
			}
			allocated <- *result.Number
		})
	}
	wg.Wait()
	close(allocated)
	seen := make(map[int64]bool)
	for number := range allocated {
		seen[number] = true
	}
	if len(seen) != workers {
		t.Fatal("concurrent writers did not number exactly one row per comment")
	}
	for n := range workers {
		if !seen[assigned+1+int64(n)] {
			t.Fatal("the concurrent sequence skipped or reused a number")
		}
	}

	survives := read(f.call(201, "POST", different, owner, `{"body":"Go retained comment"}`).Body.Bytes())
	hidden := read(f.call(201, "POST", "/api/go-private-post/go-private/comments", owner, `{"body":"Go private comment"}`).Body.Bytes())
	if survives.Number == nil || hidden.Number == nil {
		t.Fatal("new comments did not return their stable numbers")
	}
	ids := []string{hidden.ID, survives.ID}
	if numbers, err := svc.Numbers(t.Context(), foreignID, ids); err != nil || len(numbers) != 1 || numbers[survives.ID] != *survives.Number {
		t.Fatal("bulk lookup returned a private comment number to an unrelated viewer")
	}
	if numbers, err := svc.Numbers(t.Context(), ownerID, ids); err != nil || len(numbers) != 2 || numbers[hidden.ID] != *hidden.Number {
		t.Fatal("bulk lookup omitted an authorized private comment number")
	}
	var removed []comment.Comment
	for _, kind := range []string{"user", "users"} {
		thread := "/api/" + kind + "/" + ownerID + "/comments"
		root := read(f.call(201, "POST", thread, outsider, `{"body":"Go profile thread"}`).Body.Bytes())
		reply := read(f.call(201, "POST", thread, owner, fmt.Sprintf(`{"body":"Go profile reply","parentId":%q}`, root.ID)).Body.Bytes())
		removed = append(removed, root, reply)
	}
	f.call(200, "DELETE", "/api/users/"+ownerID, owner, "")
	for _, entry := range removed {
		f.call(404, "GET", direct+entry.ID, "", "")
		if _, err := svc.ByNumber(t.Context(), "", *entry.Number); !errors.Is(err, comment.ErrNotFound) {
			t.Fatal("deleting an account left a profile comment number")
		}
	}
	retained := read(f.call(200, "GET", direct+survives.ID, "", "").Body.Bytes())
	if retained.UserID != nil || retained.Author != nil || retained.Body != survives.Body {
		t.Fatal("deleting an account did not anonymize a retained comment")
	}
}
