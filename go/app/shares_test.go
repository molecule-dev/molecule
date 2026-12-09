package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/share"
)

func TestSQLiteShareHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-shares.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite share fixture")
	}
	shareHTTP(t, pool)
}

func TestPostgreSQLShareHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL share fixture")
	}
	shareHTTP(t, pool)
}

func shareHTTP(t *testing.T, pool database.Pool) {
	const parentKind = "go-document"
	const parentID = "go-shared-doc"
	const staffTeam = "go-editor-team"
	var ownerID, memberID string
	var revoked atomic.Bool
	now := time.Date(2026, 12, 7, 16, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceShare}, Clock: clock,
		ShareOwners: map[string]resource.AccessPolicy{parentKind: func(_ context.Context, _ database.DataStore, query resource.AccessRequest) (bool, error) {
			return !revoked.Load() && query.ViewerID == ownerID && query.Action == resource.Moderate &&
				(query.ResourceID == parentID || query.ResourceID == "go-other-doc"), nil
		}},
		ShareTeams: func(_ context.Context, actor string) ([]string, error) {
			if actor == memberID {
				return []string{staffTeam}, nil
			}
			return nil, nil
		},
	})
	owner, account := f.signup("go-share-owner")
	ownerID = account
	member, account := f.signup("go-share-member")
	memberID = account
	outsider, outsiderID := f.signup("go-share-outsider")
	service, ok := bond.Get[*share.Service](f.runtime.Registry(), share.Category)
	if !ok || service == nil {
		t.Fatal("share library did not bind to the application")
	}
	ctx := t.Context()
	ref := share.Ref{Type: parentKind, ID: parentID}
	editor, err := service.AuthorizeEditor(ctx, ownerID, ref)
	if err != nil {
		t.Fatal("owner could not administer the test resource")
	}
	if _, err := service.AuthorizeEditor(ctx, outsiderID, ref); !errors.Is(err, share.ErrForbidden) {
		t.Fatal("outsider could mint grants")
	}
	deny := "/api/resource-shares/" + parentKind + "/" + parentID
	links := "/api/resource-share-links/" + parentKind + "/" + parentID
	for _, response := range []*httptest.ResponseRecorder{
		f.call(401, "GET", deny, "", ""),
		f.call(403, "GET", deny, outsider, ""),
		f.call(403, "GET", links, outsider, ""),
	} {
		if response.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("a share authorization response was cacheable")
		}
	}
	f.call(405, "POST", deny, owner, `{}`)
	f.call(405, "POST", links, owner, `{}`)
	if result := f.call(200, "GET", deny+"/role", outsider, ""); result.Body.String() != `{"role":null}` ||
		result.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("unknown effective role did not use null")
	}

	direct := share.Principal{Type: share.User, ID: memberID}
	expired := now.Add(-time.Minute)
	expiredGrant, err := editor.Grant(ctx, share.GrantInput{Principal: direct, Role: share.Owner, ExpiresAt: &expired})
	if err != nil || expiredGrant.GrantedBy == nil || *expiredGrant.GrantedBy != ownerID {
		t.Fatal("direct grant did not persist its trusted granting account")
	}
	if got, err := service.PrincipalRole(ctx, ref, direct); got != "" || err != nil {
		t.Fatal("expired grant remained effective")
	}
	replaced, err := editor.Grant(ctx, share.GrantInput{Principal: direct, Role: share.Viewer})
	if err != nil || replaced.ID != expiredGrant.ID || replaced.ExpiresAt != nil {
		t.Fatal("granting an existing principal did not update the stable identity")
	}
	staff := share.Principal{Type: share.Team, ID: staffTeam}
	if _, err := editor.Grant(ctx, share.GrantInput{Principal: staff, Role: share.EditorRole}); err != nil {
		t.Fatal("could not establish a team grant")
	}
	public := share.Principal{Type: share.Public, ID: "*"}
	if _, err := editor.Grant(ctx, share.GrantInput{Principal: public, Role: share.Commenter}); err != nil {
		t.Fatal("could not establish a public grant")
	}
	if result := f.call(200, "GET", deny+"/role", member, ""); result.Body.String() != `{"role":"editor"}` {
		t.Fatal("effective role ignored the user's trusted team membership")
	}
	if result := f.call(200, "GET", deny+"/role?teamIds=go-editor-team", outsider, ""); result.Body.String() != `{"role":"commenter"}` {
		t.Fatal("caller-controlled team query changed effective permissions")
	}
	if err := service.RequireRole(ctx, ref, share.EditorRole, outsiderID, nil); !errors.Is(err, share.ErrForbidden) {
		t.Fatal("lower public role was treated as an editor")
	}
	if got, err := service.ListGrantsForUser(ctx, memberID); err != nil || len(got) != 1 || got[0].ID != replaced.ID {
		t.Fatal("direct shares for a user included an unrelated principal")
	}
	var page share.Page
	list := f.call(200, "GET", deny+"?principalType=team&limit=1", owner, "")
	if list.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(list.Body.Bytes(), &page) != nil ||
		len(page.Data) != 1 || page.Total != 1 || page.Limit != 1 || page.Data[0].PrincipalID != staffTeam {
		t.Fatal("authorized grant list did not preserve scope and filters")
	}
	page = share.Page{}
	clamped := f.call(200, "GET", deny+"?principalType=unknown&limit=999999&offset=92233720368547758079", owner, "")
	if json.Unmarshal(clamped.Body.Bytes(), &page) != nil || page.Offset != 2147483647 ||
		page.Limit != 500 || page.Total != 3 || page.Data == nil || len(page.Data) != 0 {
		t.Fatal("share grant pagination did not retain the bounded TypeScript envelope")
	}
	second, err := service.AuthorizeEditor(ctx, ownerID, share.Ref{Type: parentKind, ID: "go-other-doc"})
	if err != nil {
		t.Fatal("test second resource was not configured")
	}
	if _, err := second.UpdateGrant(ctx, replaced.ID, share.UpdateGrant{}); !errors.Is(err, share.ErrNotFound) {
		t.Fatal("grant identity resolved across its resource scope")
	}
	newRole := share.Commenter
	if _, err := editor.UpdateGrant(ctx, replaced.ID, share.UpdateGrant{Role: &newRole, ExpiresAt: resourcewire.Optional[*time.Time]{Set: true, Value: &expired}}); err != nil {
		t.Fatal("could not update an owned grant")
	}
	if result, err := editor.ReadGrant(ctx, replaced.ID); err != nil || result.ExpiresAt == nil || result.Role != share.Commenter {
		t.Fatal("explicit grant expiry and role were not persisted")
	}
	if err := editor.RevokeGrant(ctx, replaced.ID); err != nil {
		t.Fatal("could not remove direct grant")
	}
	if err := editor.RevokePrincipal(ctx, staff); err != nil {
		t.Fatal("could not revoke team grant")
	}
	established := make(chan error, 2)
	for _, role := range []share.Role{share.Owner, share.Viewer} {
		go func() {
			_, err := editor.Grant(ctx, share.GrantInput{Principal: direct, Role: role})
			established <- err
		}()
	}
	for range 2 {
		if err := <-established; err != nil {
			t.Fatal("simultaneous grant of the same principal was not idempotent")
		}
	}
	if got, err := service.ListGrantsForUser(ctx, memberID); err != nil || len(got) != 1 {
		t.Fatal("concurrent retries duplicated an access grant")
	}
	future := now.Add(time.Hour)
	link, err := editor.CreateLink(ctx, share.EditorRole, &future)
	if err != nil || !isID(link.ID) || len(link.Slug) != 32 || link.CreatedBy == nil || *link.CreatedBy != ownerID ||
		strings.Contains(fmt.Sprintf("%v %#v", link, link), link.Slug) {
		t.Fatal("link did not have a protected bearer slug and owner identity")
	}
	publicPath := "/api/resource-share-links/resolve/" + link.Slug
	resolution := f.call(200, "GET", publicPath, "", "")
	var found share.Link
	if json.Unmarshal(resolution.Body.Bytes(), &found) != nil || found.ID != link.ID || found.Role != share.EditorRole ||
		resolution.Header().Get("Cache-Control") != "no-store" || resolution.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatal("resolve did not return its capability and safe headers")
	}
	f.call(403, "GET", links, member, "")
	var owned struct{ Data []share.Link }
	listedLinks := f.call(200, "GET", links, owner, "")
	if listedLinks.Header().Get("Cache-Control") != "no-store" ||
		json.Unmarshal(listedLinks.Body.Bytes(), &owned) != nil || len(owned.Data) != 1 || owned.Data[0].ID != link.ID {
		t.Fatal("link enumeration did not return the authorized resource")
	}
	if _, err := second.RevokeLink(ctx, link.ID); !errors.Is(err, share.ErrLinkNotFound) {
		t.Fatal("wrong resource could revoke the share capability")
	}
	firstRevocation, err := editor.RevokeLink(ctx, link.ID)
	if err != nil || firstRevocation.RevokedAt == nil {
		t.Fatal("authorized link revocation did not persist")
	}
	secondRevocation, err := editor.RevokeLink(ctx, link.ID)
	if err != nil || secondRevocation.RevokedAt == nil || *secondRevocation.RevokedAt != *firstRevocation.RevokedAt {
		t.Fatal("link revocation retry changed its original timestamp")
	}
	refusal := f.call(404, "GET", publicPath, "", "")
	if refusal.Header().Get("Cache-Control") != "no-store" ||
		!strings.Contains(refusal.Body.String(), `"error":"Share link not found"`) ||
		!strings.Contains(refusal.Body.String(), `"errorKey":"share.error.linkNotFound"`) {
		t.Fatal("revoked share response changed its fallback or cache control")
	}
	expiredLink, err := editor.CreateLink(ctx, share.Viewer, &expired)
	if err != nil {
		t.Fatal("could not establish expired link fixture")
	}
	f.call(404, "GET", "/api/resource-share-links/resolve/"+expiredLink.Slug, "", "")
	store := pool.(database.Stores).DataStore()
	legacyGrant := strings.ReplaceAll(uuid.New(), "-", "")
	if _, err := store.Create(ctx, "resource-shares", database.Record{
		"id": legacyGrant, "resourceType": parentKind, "resourceId": parentID, "principalType": share.Team,
		"principalId": "go-legacy-team", "role": share.Viewer, "grantedBy": ownerID, "createdAt": now, "updatedAt": now,
	}); err != nil {
		t.Fatal("could not seed a compact grant from the SQLite migration format")
	}
	if grant, err := editor.UpdateGrant(ctx, legacyGrant, share.UpdateGrant{Role: &newRole}); err != nil || grant.Role != newRole {
		t.Fatal("the editor could not update an existing compact grant")
	}
	if err := editor.RevokeGrant(ctx, legacyGrant); err != nil {
		t.Fatal("the editor could not revoke an existing compact grant")
	}
	if _, err := editor.ReadGrant(ctx, legacyGrant); !errors.Is(err, share.ErrNotFound) {
		t.Fatal("the revoked compact grant remained reachable")
	}
	legacyLink, legacySlug := strings.ReplaceAll(uuid.New(), "-", ""), share.GenerateSlug()
	if _, err := store.Create(ctx, "resource-share-links", database.Record{
		"id": legacyLink, "resourceType": parentKind, "resourceId": parentID, "slug": legacySlug, "role": share.Viewer,
		"createdBy": ownerID, "createdAt": now, "updatedAt": now,
	}); err != nil {
		t.Fatal("could not seed a compact link from the SQLite migration format")
	}
	legacyURL := "/api/resource-share-links/resolve/" + legacySlug
	f.call(200, "GET", legacyURL, "", "")
	if link, err := editor.RevokeLink(ctx, legacyLink); err != nil || link.RevokedAt == nil {
		t.Fatal("the editor could not revoke an existing compact link")
	}
	f.call(404, "GET", legacyURL, "", "")
	revoked.Store(true)
	if _, err := editor.CreateLink(ctx, share.Viewer, nil); !errors.Is(err, share.ErrForbidden) {
		t.Fatal("previously issued editor bypassed resource policy revocation")
	}
}
