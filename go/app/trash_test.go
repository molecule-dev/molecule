package app

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/trash"
)

func TestSQLiteTrashHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-trash.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	trashHTTP(t, pool)
}

func TestPostgreSQLTrashHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	schema := strings.ReplaceAll(trashSchema[0], `"snapshot" TEXT`, `"snapshot" JSONB`)
	if _, err := pool.Exec(t.Context(), schema); err != nil {
		t.Fatal("could not initialize the PostgreSQL JSONB fixture")
	}
	trashHTTP(t, pool)
}

func trashHTTP(t *testing.T, pool database.Pool) {
	const entries = "/api/trash"
	const parentPath = "/api/go-projects/"
	var ownerID string
	var fail atomic.Bool
	var restores atomic.Int32
	var ticks atomic.Int64
	start := time.Date(2026, 12, 7, 8, 0, 0, 0, time.UTC)
	clock := func() time.Time { return start.Add(time.Duration(ticks.Add(1)) * time.Millisecond) }
	resolve := func(_ context.Context, parent trash.OwnerContext) (bool, error) {
		return parent.UserID == ownerID && strings.HasPrefix(parent.ResourceID, "go-trash-"), nil
	}
	owners := map[string]trash.OwnerResolver{"go-projects": resolve, "go-no-restore": resolve}
	callbacks := map[string]trash.RestoreCallback{"go-projects": func(ctx context.Context, tx database.DataStore, item trash.TrashedItem) error {
		restores.Add(1)
		if item.UserID == nil {
			return errors.New("fixture owner missing")
		}
		_, err := tx.Create(ctx, "go_trash_parents", database.Record{"id": item.ResourceID, "userId": *item.UserID, "snapshot": string(item.Snapshot)})
		if fail.Load() {
			return errors.New("fixture restore failure")
		}
		return err
	}}
	if runtime, err := New(t.Context(), Config{Database: pool, TrashAdmin: true, Resources: []Resource{ResourceUser, ResourceTrash}}); runtime != nil || err == nil {
		t.Fatal("trash administration initialized without its permissions provider")
	}
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, Clock: clock, TrashOwners: owners, TrashRestore: callbacks,
		Permissions: access, TrashAdmin: true,
		Resources: []Resource{ResourceUser, ResourceVersionHistory, ResourceTrash}})
	if _, err := pool.Exec(t.Context(), `CREATE TABLE "go_trash_parents" ("id" TEXT PRIMARY KEY, "userId" UUID, "snapshot" TEXT)`); err != nil {
		t.Fatal("could not create restore fixture table")
	}
	owner, id := f.signup("go-trash-owner")
	ownerID = id
	outsider, outsiderID := f.signup("go-trash-outsider")
	service, err := bond.RequireSingleton[*trash.Service](f.runtime.Registry(), trash.Category)
	if err != nil {
		t.Fatal("trash service was not bound to the application's registry")
	}
	read := func(responseBody []byte) trash.TrashedItem {
		t.Helper()
		var result trash.TrashedItem
		if err := json.Unmarshal(responseBody, &result); err != nil || !isID(result.ID) || result.TrashedAt == "" {
			t.Fatal("trash response did not contain its required fields")
		}
		return result
	}
	count := func(token, query, expected string) {
		t.Helper()
		if result := f.call(200, "GET", entries+"/count"+query, token, ""); result.Body.String() != expected {
			t.Fatal("trash count changed its envelope or owner/active scope")
		}
	}
	create := func(path, body string) trash.TrashedItem {
		t.Helper()
		return read(f.call(201, "POST", path+"/trash", owner, body).Body.Bytes())
	}

	f.call(401, "GET", entries, "", "")
	f.call(404, "POST", parentPath+"go-trash-main/trash", outsider, `{"snapshot":null}`)
	f.call(404, "POST", "/api/go-unregistered/go-trash-main/trash", owner, `{"snapshot":null}`)
	f.call(400, "POST", parentPath+"go-trash-main/trash", owner, `{"snapshot":1,"ttlMs":1.5}`)
	f.call(400, "POST", parentPath+"go-trash-main/trash", owner, `{"snapshot":1,"ttlMs":0}`)
	f.call(400, "POST", parentPath+"go-trash-main/trash", owner, `{"reason":"go-missing"}`)
	invalid := f.call(400, "POST", parentPath+"go-trash-main/trash", owner, `{"reason":8,"ttlMs":1.5}`)
	var validationError httpmiddleware.ErrorBody
	if err := json.Unmarshal(invalid.Body.Bytes(), &validationError); err != nil || validationError.ErrorKey != "trash.error.validationFailed" ||
		validationError.Error != "snapshot: Invalid input, reason: Invalid input: expected string, received number, ttlMs: Invalid input: expected int, received number" {
		t.Fatal("invalid trash creation did not return the public TypeScript field errors in order")
	}
	item := create(parentPath+"go-trash-main", `{"snapshot":"null","reason":"go-audit","ttlMs":1000,"userId":"go-forged"}`)
	if item.UserID == nil || *item.UserID != ownerID || item.ExpiresAt == nil || item.Reason == nil || *item.Reason != "go-audit" ||
		item.RestoredAt != nil || item.PurgedAt != nil || string(item.Snapshot) != `"null"` {
		t.Fatal("trash did not return the correct owner, timestamp defaults, retention or scalar type")
	}
	createdAt, _ := time.Parse(time.RFC3339Nano, item.TrashedAt)
	expiresAt, _ := time.Parse(time.RFC3339Nano, *item.ExpiresAt)
	if expiresAt.Sub(createdAt) != time.Second {
		t.Fatal("expiry did not use the requested retention window")
	}
	path := entries + "/" + item.ID
	parent := trash.OwnerContext{UserID: ownerID, ResourceType: item.ResourceType, ResourceID: item.ResourceID}
	if active, err := service.ActiveForResource(t.Context(), parent); err != nil || active.ID != item.ID {
		t.Fatal("owner could not find the active resource snapshot")
	}
	f.call(404, "GET", path, outsider, "")
	f.call(404, "POST", path+"/restore", outsider, "")
	f.call(404, "POST", path+"/purge", outsider, "")
	count(outsider, "?userId="+ownerID, `{"total":0}`)
	count(owner, "?resourceType=go-projects", `{"total":1}`)
	count(owner, "?resourceType=go-other", `{"total":0}`)
	if got := read(f.call(200, "GET", path, owner, "").Body.Bytes()); string(got.Snapshot) != `"null"` {
		t.Fatal("database changed a JSON string into another scalar")
	}

	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	fail.Store(true)
	f.call(500, "POST", path+"/restore", owner, "")
	if row, err := store.FindByID(t.Context(), "go_trash_parents", item.ResourceID); err != nil || row != nil {
		t.Fatal("failed restore committed a parent write")
	}
	if current := read(f.call(200, "GET", path, owner, "").Body.Bytes()); current.RestoredAt != nil {
		t.Fatal("failed restore marked the snapshot as restored")
	}
	fail.Store(false)
	var wg sync.WaitGroup
	var successes atomic.Int32
	for range 8 {
		wg.Go(func() {
			restored, err := service.Restore(t.Context(), ownerID, item.ID)
			switch {
			case err == nil && restored.RestoredAt != nil && restored.RestoredBy != nil && *restored.RestoredBy == ownerID:
				successes.Add(1)
			case errors.Is(err, trash.ErrResolved):
			default:
				t.Errorf("restore did not return success or a resolution conflict: %v", err)
			}
		})
	}
	wg.Wait()
	if successes.Load() != 1 || restores.Load() != 2 {
		t.Fatal("concurrent restore invoked the callback more than once after the failed attempt")
	}
	if row, err := store.FindByID(t.Context(), "go_trash_parents", item.ResourceID); err != nil || row["snapshot"] != `"null"` {
		t.Fatal("successful restore did not commit the correct parent snapshot")
	}
	f.call(409, "POST", path+"/restore", owner, "")
	count(owner, "", `{"total":0}`)
	count(owner, "?includeInactive=1", `{"total":1}`)
	if purged := read(f.call(200, "POST", path+"/purge", owner, "").Body.Bytes()); purged.PurgedAt == nil || purged.RestoredAt == nil {
		t.Fatal("purge did not preserve the audit row")
	}
	f.call(404, "POST", path+"/purge", owner, "")

	noCallback := create("/api/go-no-restore/go-trash-test", `{"snapshot":null,"ttlMs":20}`)
	f.call(501, "POST", entries+"/"+noCallback.ID+"/restore", owner, "")
	untimed := create(parentPath+"go-trash-permanent", `{"snapshot":42}`)
	if n, err := service.PurgeExpired(t.Context(), start.Add(time.Minute)); err != nil || n != 1 {
		t.Fatal("expiry maintenance did not purge only the active expired row")
	}
	if expired := read(f.call(200, "GET", entries+"/"+noCallback.ID, owner, "").Body.Bytes()); expired.PurgedAt == nil || string(expired.Snapshot) != "null" {
		t.Fatal("expired row was not retained for audit")
	}
	count(owner, "", `{"total":1}`)
	var page trash.Page
	if err := json.Unmarshal(f.call(200, "GET", entries+"?limit=1&includeInactive=true", owner, "").Body.Bytes(), &page); err != nil ||
		len(page.Data) != 1 || page.Data[0].ID != untimed.ID || page.Total != 3 || page.Limit != 1 {
		t.Fatal("trash page did not preserve total, order and pagination")
	}
	if err := json.Unmarshal(f.call(200, "GET", entries+"?limit=999rows&offset=-2&includeInactive=true", owner, "").Body.Bytes(), &page); err != nil ||
		len(page.Data) != 3 || page.Data[0].ID != untimed.ID || page.Limit != 500 || page.Offset != -2 {
		t.Fatal("trash pagination did not preserve the canonical limit and offset envelope")
	}
	callback, ok := service.GetRestoreCallback("go-projects")
	if !ok || !service.RemoveRestoreCallback("go-projects") || service.RemoveRestoreCallback("go-projects") {
		t.Fatal("registered restore callback could not be removed once")
	}
	pending := create(parentPath+"go-trash-panic", `{"snapshot":{"go-value":42}}`)
	f.call(501, "POST", entries+"/"+pending.ID+"/restore", owner, "")
	if err := service.SetRestoreCallback("go-projects", func(ctx context.Context, tx database.DataStore, item trash.TrashedItem) error {
		if _, err := tx.Create(ctx, "go_trash_parents", database.Record{"id": item.ResourceID, "snapshot": "go-panic-fixture"}); err != nil {
			return err
		}
		panic("go-private-restore-error")
	}); err != nil {
		t.Fatal("could not install the failing callback")
	}
	failed := f.call(500, "POST", entries+"/"+pending.ID+"/restore", owner, "")
	if !strings.Contains(failed.Body.String(), "trash.error.restoreFailed") || strings.Contains(failed.Body.String(), "go-private-restore-error") {
		t.Fatal("callback panic escaped the public restore error")
	}
	if row, err := store.FindByID(t.Context(), "go_trash_parents", pending.ResourceID); err != nil || row != nil {
		t.Fatal("callback panic did not roll back the parent write")
	}
	service.ClearRestoreCallbacks()
	if _, exists := service.GetRestoreCallback("go-projects"); exists || service.SetRestoreCallback("go-projects", callback) != nil {
		t.Fatal("restore registry could not be reset and reconfigured")
	}
	second := create(parentPath+"go-trash-panic", `{"snapshot":["go-second"]}`)
	target := trash.OwnerContext{UserID: ownerID, ResourceType: pending.ResourceType, ResourceID: pending.ResourceID}
	if active, err := service.ActiveForResource(t.Context(), target); err != nil || active.ID != second.ID {
		t.Fatal("active snapshot lookup returned an older item")
	}
	if deleted, err := service.PurgeHard(t.Context(), outsiderID, second.ID); deleted || err != nil {
		t.Fatal("hard purge reached another owner's snapshot")
	}
	if deleted, err := service.PurgeHard(t.Context(), ownerID, second.ID); !deleted || err != nil {
		t.Fatal("owner could not permanently remove one snapshot")
	}
	if n, err := service.DeleteForResource(t.Context(), target); n != 1 || err != nil {
		t.Fatal("parent cleanup did not remove the remaining scoped snapshot")
	}
	if _, err := service.ActiveForResource(t.Context(), target); !errors.Is(err, trash.ErrNotFound) {
		t.Fatal("parent cleanup left an active snapshot")
	}
	f.call(200, "GET", entries+"/"+untimed.ID, owner, "")
	adminCase := create(parentPath+"go-trash-admin-action", `{"snapshot":{"go-action":"restore"}}`)
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-trash-admin",
		Permissions: []permissions.Permission{{Action: trash.PermissionAction, Resource: trash.PermissionResource}}})
	if err != nil || access.Assign(t.Context(), "user:"+outsiderID, role.Name, "") != nil {
		t.Fatal("could not assign the explicit trash administration grant")
	}
	count(outsider, "", `{"total":2}`)
	count(outsider, "?userId="+ownerID, `{"total":2}`)
	count(outsider, "?userId="+outsiderID, `{"total":0}`)
	if _, err := service.ForActor(outsiderID, nil).Read(t.Context(), adminCase.ID); !errors.Is(err, trash.ErrNotFound) {
		t.Fatal("owner-only access inherited a grant from another app context")
	}
	adminPath := entries + "/" + adminCase.ID
	f.call(200, "GET", adminPath, outsider, "")
	adminRestore := read(f.call(200, "POST", adminPath+"/restore", outsider, "").Body.Bytes())
	if adminRestore.UserID == nil || *adminRestore.UserID != ownerID || adminRestore.RestoredBy == nil || *adminRestore.RestoredBy != outsiderID {
		t.Fatal("admin restore mixed the snapshot owner with the recorded actor")
	}
	if purged := read(f.call(200, "POST", adminPath+"/purge", outsider, "").Body.Bytes()); purged.PurgedAt == nil {
		t.Fatal("authorized admin purge did not retain the audit row")
	}
	if err := access.Revoke(t.Context(), "user:"+outsiderID, role.Name, ""); err != nil {
		t.Fatal("could not revoke the fixture grant")
	}
	f.call(404, "GET", adminPath, outsider, "")
}
