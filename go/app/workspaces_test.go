package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/workspace"
)

func TestSQLiteWorkspaceHTTP(t *testing.T) {
	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-workspace.sqlite"))
	if err != nil {
		t.Fatal("SQLite workspace fixture unavailable")
	}
	workspacesHTTP(t, db)
}

func TestPostgreSQLWorkspaceHTTP(t *testing.T) {
	db, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL workspace fixture unavailable")
	}
	workspacesHTTP(t, db)
}

func workspacesHTTP(t *testing.T, db database.Pool) {
	const root = "/api/workspaces"
	const accept = root + "/invites/accept"
	now := time.Now().UTC().Truncate(time.Millisecond)
	f := newResourceFixture(t, Config{Database: db, Resources: []Resource{ResourceUser, ResourceWorkspace}, Clock: func() time.Time { return now }})
	owner, ownerID := f.signup("go-workspace-owner")
	outsider, _ := f.signup("go-workspace-foreign")
	onboard := func(name string) (string, string, string) {
		t.Helper()
		email := name + "@example.test"
		resp := f.call(201, "POST", "/api/users", "", fmt.Sprintf(`{"username":%q,"email":%q,"password":"go-fixture-passphrase"}`, name, email))
		var payload struct {
			AccessToken string
			Props       struct{ ID string }
		}
		if json.Unmarshal(resp.Body.Bytes(), &payload) != nil || !isID(payload.Props.ID) || payload.AccessToken == "" {
			t.Fatal("email test account could not authenticate")
		}
		return payload.AccessToken, payload.Props.ID, email
	}
	member, memberID, memberEmail := onboard("go-workspace-member")
	admin, adminID, adminEmail := onboard("go-workspace-admin")
	readWorkspace := func(resp *httptest.ResponseRecorder) workspace.Workspace {
		t.Helper()
		var result workspace.Workspace
		if json.Unmarshal(resp.Body.Bytes(), &result) != nil || !isID(result.ID) || result.Slug == "" {
			t.Fatal("workspace response lacked valid identity and slug")
		}
		return result
	}
	got := func(status int, method, uri, credential, payload, key string) {
		t.Helper()
		r := f.call(status, method, uri, credential, payload)
		if !strings.Contains(r.Body.String(), key) {
			t.Fatalf("workspace response HTTP %d did not use %s", status, key)
		}
	}
	f.call(401, "GET", root, "", "")
	got(400, "POST", root, owner, `{"name":"Go Group","slug":null}`, "workspace.error.validationFailed")
	got(400, "POST", root, owner, `{"Name":"Go Group"}`, "workspace.error.validationFailed")
	first := readWorkspace(f.call(201, "POST", root, owner, `{"name":"Go Group","ownerId":"go-spoof"}`))
	second := readWorkspace(f.call(201, "POST", root, owner, `{"name":"Go Group"}`))
	if first.Slug != "go-group" || second.Slug == first.Slug || first.OwnerID != ownerID || first.DeletedAt != nil {
		t.Fatal("creation did not derive unique slugs and trusted ownership")
	}
	got(409, "POST", root, owner, `{"name":"Go Conflict","slug":"go-group"}`, "workspace.error.slugTaken")
	got(409, "PATCH", root+"/"+second.ID, owner, `{"slug":"go-group"}`, "workspace.error.slugTaken")
	if unchanged := readWorkspace(f.call(200, "GET", root+"/"+second.ID, owner, "")); unchanged.Slug != second.Slug {
		t.Fatal("a rejected slug change still mutated the workspace")
	}
	longName := fmt.Sprintf(`{"name":%q}`, strings.Repeat("x", 255))
	long := readWorkspace(f.call(201, "POST", root, outsider, longName))
	longDuplicate := readWorkspace(f.call(201, "POST", root, outsider, longName))
	if len(long.Slug) != 255 || len(longDuplicate.Slug) != 255 || !strings.HasSuffix(longDuplicate.Slug, "-2") {
		t.Fatal("colliding slugs must fit the declared database length")
	}
	space := root + "/" + first.ID
	got(403, "GET", space, outsider, "", "workspace.error.notAMember")
	got(409, "PATCH", space+"/members/"+ownerID, owner, `{"role":"admin"}`, "workspace.error.lastOwner")
	got(409, "DELETE", space+"/members/"+ownerID, owner, "", "workspace.error.lastOwner")
	createInvite := func(email string, role workspace.Role) workspace.Invite {
		t.Helper()
		var invite workspace.Invite
		r := f.call(201, "POST", space+"/invites", owner, fmt.Sprintf(`{"email":%q,"role":%q}`, email, role))
		if json.Unmarshal(r.Body.Bytes(), &invite) != nil || !isID(invite.ID) || invite.WorkspaceID != first.ID || len(invite.Token) != 64 || invite.Role != role {
			t.Fatal("workspace invitation lacked an expiring capability or trusted scope")
		}
		return invite
	}
	memberInvite := createInvite(strings.ToUpper(memberEmail), workspace.Member)
	again := createInvite(memberEmail, workspace.Member)
	if memberInvite.Email != strings.ToUpper(memberEmail) || again.Email != memberInvite.Email ||
		again.ID != memberInvite.ID || again.Token != memberInvite.Token || again.ExpiresAt != memberInvite.ExpiresAt {
		t.Fatal("the pending invite changed on retry")
	}
	adminInvite := createInvite(adminEmail, workspace.Admin)
	adminPayload := fmt.Sprintf(`{"token":%q}`, adminInvite.Token)
	got(400, "POST", accept, outsider, adminPayload, "workspace.error.invalidInvite")
	got(400, "POST", accept, member, adminPayload, "workspace.error.invalidInvite")
	now = now.Add(time.Second)
	f.call(200, "POST", accept, admin, adminPayload)
	got(400, "POST", accept, admin, adminPayload, "workspace.error.invalidInvite")
	got(403, "PATCH", space+"/members/"+ownerID, admin, `{"role":"member"}`, "workspace.error.cannotGrantHigherRole")
	got(403, "DELETE", space+"/members/"+ownerID, admin, "", "workspace.error.cannotGrantHigherRole")
	got(403, "POST", space+"/invites", admin, `{"email":"go-promote@example.test","role":"owner"}`, "workspace.error.cannotGrantHigherRole")
	accepted := readWorkspace(f.call(200, "GET", space, admin, ""))
	acceptedAt, err := time.Parse(time.RFC3339Nano, accepted.UpdatedAt)
	if err != nil || !acceptedAt.Equal(now) {
		t.Fatal("accepting an invitation did not update the active workspace timestamp")
	}
	f.call(204, "DELETE", space+"/invites/"+adminInvite.ID, owner, "")
	removed, err := db.Query(t.Context(), `SELECT count(*) FROM "workspace_invites" WHERE "id" = $1`, adminInvite.ID)
	if err != nil || len(removed.Values) != 1 || removed.Values[0][0] != int64(0) {
		t.Fatal("revoking the accepted invitation did not remove its record")
	}
	now = now.Add(time.Second)
	changed := readWorkspace(f.call(200, "PATCH", space, admin, `{"name":"Go Renamed","ownerId":"go-spoof"}`))
	if changed.Name != "Go Renamed" || changed.OwnerID != ownerID || changed.UpdatedAt != accepted.UpdatedAt {
		t.Fatal("admin update changed an immutable field or failed to update name")
	}
	memberPayload := fmt.Sprintf(`{"token":%q}`, memberInvite.Token)
	var calls sync.WaitGroup
	statuses := make(chan int, 2)
	for range 2 {
		calls.Go(func() {
			req := httptest.NewRequest(http.MethodPost, accept, strings.NewReader(memberPayload))
			req.Header.Set("Authorization", "Bearer "+member)
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			f.runtime.ServeHTTP(w, req)
			statuses <- w.Code
		})
	}
	calls.Wait()
	close(statuses)
	claims := map[int]int{}
	for code := range statuses {
		claims[code]++
	}
	if len(claims) != 2 || claims[200] != 1 || claims[400] != 1 {
		t.Fatalf("expected exactly one concurrent invite claim, got %v", claims)
	}
	f.call(200, "GET", space, member, "")
	got(403, "PATCH", space, member, `{"name":"Go blocked"}`, "workspace.error.insufficientRole")
	got(403, "GET", space+"/invites", member, "", "workspace.error.insufficientRole")
	now = now.Add(time.Second)
	var promotion workspace.Membership
	if json.Unmarshal(f.call(200, "PATCH", space+"/members/"+memberID, admin, `{"role":"admin"}`).Body.Bytes(), &promotion) != nil || promotion.Role != workspace.Admin {
		t.Fatal("member promotion did not return the updated role")
	}
	joined, err := time.Parse(time.RFC3339Nano, promotion.JoinedAt)
	if err != nil || !joined.Equal(now.Add(-time.Second)) {
		t.Fatal("the role edit changed the original membership timestamp")
	}
	var members struct{ Data []workspace.Membership }
	if json.Unmarshal(f.call(200, "GET", space+"/members", owner, "").Body.Bytes(), &members) != nil || len(members.Data) != 3 {
		t.Fatal("membership listing did not include exactly the accounts that joined")
	}
	revoke := createInvite("go-workspace-revoke@example.test", workspace.Member)
	f.call(204, "DELETE", root+"/"+second.ID+"/invites/"+revoke.ID, owner, "")
	var listing struct{ Data []workspace.Invite }
	if json.Unmarshal(f.call(200, "GET", space+"/invites", owner, "").Body.Bytes(), &listing) != nil ||
		len(listing.Data) != 1 || listing.Data[0].ID != revoke.ID {
		t.Fatal("revocation in another workspace changed the pending invitation")
	}
	f.call(204, "DELETE", space+"/invites/"+revoke.ID, admin, "")
	expired := createInvite(memberEmail, workspace.Member)
	if _, err := db.Exec(t.Context(), `UPDATE "workspace_invites" SET "expiresAt" = $1 WHERE "id" = $2`, now.Add(-time.Second), expired.ID); err != nil {
		t.Fatal("could not expire the isolated invite fixture")
	}
	got(400, "POST", accept, member, fmt.Sprintf(`{"token":%q}`, expired.Token), "workspace.error.invalidInvite")
	pending := createInvite("go-workspace-pending@example.test", workspace.Member)
	f.call(204, "DELETE", space+"/members/"+adminID, admin, "")
	got(403, "GET", space, admin, "", "workspace.error.notAMember")
	f.call(204, "DELETE", space, owner, "")
	got(403, "GET", space, member, "", "workspace.error.notAMember")
	got(400, "POST", accept, member, fmt.Sprintf(`{"token":%q}`, pending.Token), "workspace.error.invalidInvite")
	rows, err := db.Query(t.Context(), `SELECT "deletedAt", (SELECT COUNT(*) FROM "workspace_members" WHERE "workspaceId" = $1),
		(SELECT COUNT(*) FROM "workspace_invites" WHERE "workspaceId" = $1) FROM "workspaces" WHERE "id" = $1`, first.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] == nil || rows.Values[0][1] != int64(0) || rows.Values[0][2] != int64(0) {
		t.Fatal("soft deletion did not remove memberships and invitations atomically")
	}
	var page workspace.Page
	if json.Unmarshal(f.call(200, "GET", root, owner, "").Body.Bytes(), &page) != nil || page.Total != 1 ||
		len(page.Data) != 1 || page.Data[0].ID != second.ID || page.Limit != 20 {
		t.Fatal("workspace list included deleted data or lost its remaining workspace")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?limit=2items", owner, "").Body.Bytes(), &page) != nil || page.Limit != 2 {
		t.Fatal("workspace pagination lost TypeScript integer-prefix handling")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?offset=-2", owner, "").Body.Bytes(), &page) != nil ||
		page.Offset != -2 || len(page.Data) != 1 || page.Data[0].ID != second.ID {
		t.Fatal("workspace pagination must echo a negative offset and read from the first row")
	}
}
