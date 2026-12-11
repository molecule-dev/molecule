package firmware

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type captureBroadcast struct {
	mu      sync.Mutex
	calls   []string
	failErr error
}

func (c *captureBroadcast) Broadcast(_ context.Context, room, event string, _ any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls = append(c.calls, room+":"+event)
	return c.failErr
}

type failingInventory struct {
	SQLInventory
	failEnqueue bool
}

func (f failingInventory) Enqueue(ctx context.Context, tx database.DataStore, device DeviceIdentity, command Command, now time.Time) (database.Record, error) {
	if f.failEnqueue {
		return nil, errors.New("queue unavailable")
	}
	return f.SQLInventory.Enqueue(ctx, tx, device, command, now)
}

func openFirmwareFixture(t *testing.T) (database.Pool, database.TransactionalDataStore) {
	t.Helper()
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "firmware.sqlite"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	for _, stmt := range []string{
		`CREATE TABLE "firmware_versions" (
			"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL, "version" TEXT NOT NULL, "device_type" TEXT NOT NULL,
			"release_notes" TEXT NOT NULL DEFAULT '', "download_url" TEXT, "checksum" TEXT,
			"file_size" BIGINT NOT NULL DEFAULT 0 CHECK ("file_size" >= 0),
			"status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft','published','deprecated')),
			"released_at" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE TABLE "firmware_rollouts" (
			"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL,
			"firmware_id" UUID NOT NULL REFERENCES "firmware_versions" ("id"), "fleet_id" UUID, "device_ids" JSONB NOT NULL DEFAULT '[]',
			"strategy" TEXT NOT NULL DEFAULT 'immediate' CHECK ("strategy" IN ('immediate','canary','gradual')),
			"status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('pending','active','completed','failed','canceled')),
			"target_count" INTEGER NOT NULL DEFAULT 0, "completed_count" INTEGER NOT NULL DEFAULT 0, "failed_count" INTEGER NOT NULL DEFAULT 0,
			"progress_percent" INTEGER NOT NULL DEFAULT 0, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE TABLE "firmware_update_tasks" (
			"id" UUID PRIMARY KEY NOT NULL, "rollout_id" UUID NOT NULL REFERENCES "firmware_rollouts" ("id"),
			"firmware_id" UUID NOT NULL REFERENCES "firmware_versions" ("id"), "device_id" UUID NOT NULL,
			"status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','in_progress','completed','failed')),
			"error_message" TEXT, "completed_at" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE TABLE "iot_devices" ("id" UUID PRIMARY KEY, "owner_id" UUID NOT NULL, "firmware_version" TEXT, "updated_at" TIMESTAMPTZ)`,
		`CREATE TABLE "fleets" ("id" UUID PRIMARY KEY, "owner_id" UUID NOT NULL)`,
		`CREATE TABLE "fleet_memberships" ("fleet_id" UUID NOT NULL, "device_id" UUID NOT NULL)`,
		`CREATE TABLE "device_commands" ("id" UUID PRIMARY KEY, "device_id" UUID NOT NULL, "command_type" TEXT NOT NULL,
			"payload" JSONB NOT NULL, "priority" TEXT, "status" TEXT, "result" JSONB, "error_message" TEXT,
			"acknowledged_at" TIMESTAMPTZ, "completed_at" TIMESTAMPTZ, "created_at" TIMESTAMPTZ, "updated_at" TIMESTAMPTZ)`,
	} {
		if _, err := pool.Exec(t.Context(), stmt); err != nil {
			t.Fatalf("create schema: %v", err)
		}
	}
	return pool, pool.(database.Stores).DataStore().(database.TransactionalDataStore)
}

func TestFirmwareValidationDecodersAndUUID(t *testing.T) {
	if !IsUUID("11111111-1111-1111-1111-111111111111") || !IsUUID("aBcDeF12-3456-7890-abcd-ef1234567890") {
		t.Fatal("IsUUID rejected valid UUIDs")
	}
	if IsUUID("") || IsUUID("not-a-uuid") || IsUUID("11111111-1111-1111-1111-11111111111") {
		t.Fatal("IsUUID accepted invalid UUID")
	}

	created, issues := DecodeCreate(json.RawMessage(`{"version":"1.0.0","device_type":"sensor","file_size":"256","download_url":"https://example.test/fw.bin","extra":"ignored"}`))
	if len(issues) != 0 || created.Version != "1.0.0" || created.DeviceType != "sensor" || created.FileSize == nil || *created.FileSize != 256 || created.DownloadURL.Value == nil {
		t.Fatalf("DecodeCreate valid: %+v issues=%+v", created, issues)
	}
	if _, issues := DecodeCreate(json.RawMessage(`{"version":"","device_type":null,"download_url":"relative","file_size":-1}`)); len(issues) != 4 {
		t.Fatalf("DecodeCreate invalid issues = %+v, want 4", issues)
	}

	updated, issues := DecodeUpdate(json.RawMessage(`{"download_url":null,"checksum":null,"file_size":null,"status":"deprecated"}`))
	if len(issues) != 0 || !updated.DownloadURL.Set || updated.DownloadURL.Value != nil || !updated.Checksum.Set || updated.Checksum.Value != nil ||
		updated.FileSize == nil || *updated.FileSize != 0 || updated.Status == nil || *updated.Status != Deprecated {
		t.Fatalf("DecodeUpdate nullable: %+v issues=%+v", updated, issues)
	}
	if _, issues := DecodeUpdate(json.RawMessage(`{"status":"bad","file_size":[true]}`)); len(issues) != 2 {
		t.Fatalf("DecodeUpdate invalid issues = %+v, want 2", issues)
	}

	rollout, issues := DecodeRollout(json.RawMessage(`{"firmware_id":"fw-1","device_ids":["d1"],"fleet_id":null,"strategy":"canary"}`))
	if len(issues) != 0 || rollout.FirmwareID != "fw-1" || len(rollout.DeviceIDs) != 1 || rollout.Strategy != Canary {
		t.Fatalf("DecodeRollout valid: %+v issues=%+v", rollout, issues)
	}
	if _, issues := DecodeRollout(json.RawMessage(`{"device_ids":[123],"strategy":"bogus"}`)); len(issues) != 3 {
		t.Fatalf("DecodeRollout invalid issues = %+v, want 3", issues)
	}

	status, issues := DecodeStatus(json.RawMessage(`{"status":"failed","error_message":"checksum mismatch"}`))
	if len(issues) != 0 || status.Status != Failed || status.ErrorMessage == nil || *status.ErrorMessage != "checksum mismatch" {
		t.Fatalf("DecodeStatus valid: %+v issues=%+v", status, issues)
	}
	if _, issues := DecodeStatus(json.RawMessage(`null`)); len(issues) != 1 || issues[0].Code != "invalid_type" {
		t.Fatalf("DecodeStatus null issues = %+v", issues)
	}

	q, issues := DecodeVersionsQuery(url.Values{"device_type": {"sensor"}, "status": {"published"}, "page": {"2"}, "limit": {"25"}})
	if len(issues) != 0 || q.DeviceType != "sensor" || q.Status != "published" || q.Page != 2 || q.Limit != 25 {
		t.Fatalf("DecodeVersionsQuery valid: %+v issues=%+v", q, issues)
	}
	if _, issues := DecodeVersionsQuery(url.Values{"device_type": {"a", "b"}, "status": {"bad"}, "page": {"0"}, "limit": {"501"}}); len(issues) != 4 {
		t.Fatalf("DecodeVersionsQuery invalid issues = %+v, want 4", issues)
	}

	rq, issues := DecodeRolloutsQuery(url.Values{"firmware_id": {"fw-1"}, "status": {"completed"}})
	if len(issues) != 0 || rq.FirmwareID != "fw-1" || rq.Status != "completed" || rq.Page != 1 || rq.Limit != 50 {
		t.Fatalf("DecodeRolloutsQuery valid: %+v issues=%+v", rq, issues)
	}
	if _, issues := DecodeRolloutsQuery(url.Values{"status": {"draft"}}); len(issues) != 1 {
		t.Fatalf("DecodeRolloutsQuery invalid status issues = %+v", issues)
	}

	var s Size
	if err := json.Unmarshal([]byte(`"1024"`), &s); err != nil || s != 1024 {
		t.Fatalf("Size unmarshal string: %v %d", err, s)
	}
	if err := json.Unmarshal([]byte(`-5`), &s); err == nil {
		t.Fatal("Size unmarshal negative should fail")
	}
}

func TestFirmwareVersionsRolloutsAndStatusLifecycle(t *testing.T) {
	if _, err := New(nil, nil, nil, nil); err == nil {
		t.Fatal("New(nil store) should fail")
	}
	pool, store := openFirmwareFixture(t)
	owner, outsider := uuid.New(), uuid.New()
	d1, d2, dForeign := uuid.New(), uuid.New(), uuid.New()
	fleetOwn, fleetForeign := uuid.New(), uuid.New()

	for _, dev := range []struct{ id, owner string }{{d1, owner}, {d2, owner}, {dForeign, outsider}} {
		if _, err := pool.Exec(t.Context(), `INSERT INTO "iot_devices" ("id","owner_id","firmware_version") VALUES ($1,$2,'0.9.0')`, dev.id, dev.owner); err != nil {
			t.Fatalf("seed device: %v", err)
		}
	}
	for _, fl := range []struct{ id, owner string }{{fleetOwn, owner}, {fleetForeign, outsider}} {
		if _, err := pool.Exec(t.Context(), `INSERT INTO "fleets" ("id","owner_id") VALUES ($1,$2)`, fl.id, fl.owner); err != nil {
			t.Fatalf("seed fleet: %v", err)
		}
	}
	for _, m := range []struct{ fleet, dev string }{{fleetOwn, d2}, {fleetOwn, dForeign}, {fleetForeign, d1}} {
		if _, err := pool.Exec(t.Context(), `INSERT INTO "fleet_memberships" ("fleet_id","device_id") VALUES ($1,$2)`, m.fleet, m.dev); err != nil {
			t.Fatalf("seed membership: %v", err)
		}
	}

	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	broadcaster := &captureBroadcast{}
	inv := &failingInventory{}
	svc, err := New(store, inv, broadcaster, func() time.Time {
		now = now.Add(time.Second)
		return now
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	// Create version defaults + validation
	created, err := svc.CreateVersion(t.Context(), owner, CreateVersion{Version: "2.0.0", DeviceType: "sensor"})
	if err != nil || created.Status != Draft || created.ReleaseNotes != "" || created.DownloadURL != nil ||
		created.Checksum != nil || created.FileSize != 0 || created.ReleasedAt != nil {
		t.Fatalf("CreateVersion defaults: %+v %v", created, err)
	}
	if _, err := svc.ReadVersion(t.Context(), outsider, created.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-owner ReadVersion: %v", err)
	}
	if got, err := svc.ReadVersion(t.Context(), owner, strings.ToUpper(created.ID)); err != nil || got.ID != created.ID {
		t.Fatalf("uppercase ReadVersion: %+v %v", got, err)
	}

	// Update version (set then clear nullable fields)
	dl := "https://example.test/v2.bin"
	cs := "sha256:abc"
	notes := "Initial notes"
	sz := Size(4096)
	updated, err := svc.UpdateVersion(t.Context(), owner, created.ID, UpdateVersion{
		VersionInput: VersionInput{
			ReleaseNotes: &notes,
			DownloadURL:  resourcewire.Optional[*string]{Value: &dl, Set: true},
			Checksum:     resourcewire.Optional[*string]{Value: &cs, Set: true},
			FileSize:     &sz,
		},
	})
	if err != nil || updated.ReleaseNotes != notes || updated.DownloadURL == nil || *updated.DownloadURL != dl ||
		updated.Checksum == nil || *updated.Checksum != cs || updated.FileSize != 4096 {
		t.Fatalf("UpdateVersion set fields: %+v %v", updated, err)
	}
	cleared, err := svc.UpdateVersion(t.Context(), owner, created.ID, UpdateVersion{
		VersionInput: VersionInput{
			DownloadURL: resourcewire.Optional[*string]{Value: nil, Set: true},
			Checksum:    resourcewire.Optional[*string]{Value: nil, Set: true},
		},
	})
	if err != nil || cleared.DownloadURL != nil || cleared.Checksum != nil {
		t.Fatalf("UpdateVersion clear nullable fields: %+v %v", cleared, err)
	}

	// Rollout before publish rejected with ErrNotPublished
	if _, err := svc.CreateRollout(t.Context(), owner, CreateRollout{FirmwareID: created.ID, DeviceIDs: []string{d1}}); !errors.Is(err, ErrNotPublished) {
		t.Fatalf("draft rollout = %v, want ErrNotPublished", err)
	}

	// Publish version
	published, err := svc.PublishVersion(t.Context(), owner, created.ID)
	if err != nil || published.Status != Published || published.ReleasedAt == nil || *published.ReleasedAt != published.UpdatedAt {
		t.Fatalf("PublishVersion: %+v %v", published, err)
	}

	// ListVersions filter + pagination
	listedVersions, err := svc.ListVersions(t.Context(), owner, ListOptions{DeviceType: "sensor", Status: "published", Page: 1, Limit: 10})
	if err != nil || len(listedVersions) != 1 || listedVersions[0].ID != created.ID {
		t.Fatalf("ListVersions: %+v %v", listedVersions, err)
	}

	// Foreign fleet ignored, malformed fleet ignored, foreign devices excluded, transactional rollback on Enqueue error
	badFleet := "not-a-uuid"
	if _, err := svc.CreateRollout(t.Context(), owner, CreateRollout{FirmwareID: created.ID, FleetID: &badFleet}); !errors.Is(err, ErrTargets) {
		t.Fatalf("malformed fleet without devices = %v, want ErrTargets", err)
	}
	if _, err := svc.CreateRollout(t.Context(), owner, CreateRollout{FirmwareID: created.ID, FleetID: &fleetForeign}); !errors.Is(err, ErrTargets) {
		t.Fatalf("foreign fleet = %v, want ErrTargets", err)
	}

	inv.failEnqueue = true
	if _, err := svc.CreateRollout(t.Context(), owner, CreateRollout{FirmwareID: created.ID, DeviceIDs: []string{d1}, FleetID: &fleetOwn}); err == nil {
		t.Fatal("failed enqueue should abort rollout")
	}
	if len(broadcaster.calls) != 0 {
		t.Fatalf("failed tx should not broadcast: %v", broadcaster.calls)
	}
	inv.failEnqueue = false

	// Successful rollout deduplicates explicit + fleet, excludes foreign devices, tolerates broadcast errors
	broadcaster.failErr = errors.New("realtime offline")
	rollout, err := svc.CreateRollout(t.Context(), owner, CreateRollout{
		FirmwareID: strings.ToUpper(created.ID),
		DeviceIDs:  []string{strings.ToUpper(d1), d1, dForeign},
		FleetID:    &fleetOwn,
		Strategy:   Gradual,
	})
	if err != nil || rollout.Strategy != Gradual || rollout.Status != Active || rollout.TargetCount != 2 ||
		!reflect.DeepEqual(rollout.DeviceIDs, []string{d1, d2}) {
		t.Fatalf("CreateRollout: %+v %v", rollout, err)
	}
	if len(broadcaster.calls) != 4 {
		t.Fatalf("expected 4 broadcasts (2 per target), got %v", broadcaster.calls)
	}

	// ListRollouts non-UUID firmware_id returns empty slice, matching returns rollout
	if empty, err := svc.ListRollouts(t.Context(), owner, ListOptions{FirmwareID: "not-a-uuid"}); err != nil || len(empty) != 0 {
		t.Fatalf("ListRollouts non-uuid = (%+v, %v)", empty, err)
	}

	// RecordStatus transitions: in_progress, failed (with error), completed (bumps firmware_version), delayed report ignored, retry after failure succeeds, canceled preserved
	if err := svc.RecordStatus(t.Context(), DeviceIdentity{OwnerID: outsider, DeviceID: d1}, rollout.ID, StatusInput{Status: Completed}); !errors.Is(err, ErrTaskNotFound) {
		t.Fatalf("cross-owner RecordStatus = %v", err)
	}
	if err := svc.RecordStatus(t.Context(), DeviceIdentity{OwnerID: owner, DeviceID: d1}, rollout.ID, StatusInput{Status: InProgress}); err != nil {
		t.Fatalf("in_progress RecordStatus: %v", err)
	}
	errMsg := "flash failed"
	if err := svc.RecordStatus(t.Context(), DeviceIdentity{OwnerID: owner, DeviceID: d2}, rollout.ID, StatusInput{Status: Failed, ErrorMessage: &errMsg}); err != nil {
		t.Fatalf("failed RecordStatus: %v", err)
	}
	if err := svc.RecordStatus(t.Context(), DeviceIdentity{OwnerID: owner, DeviceID: d1}, rollout.ID, StatusInput{Status: Completed}); err != nil {
		t.Fatalf("completed RecordStatus: %v", err)
	}
	// Delayed failure on already-completed d1 is ignored
	if err := svc.RecordStatus(t.Context(), DeviceIdentity{OwnerID: owner, DeviceID: d1}, rollout.ID, StatusInput{Status: Failed}); err != nil {
		t.Fatalf("delayed RecordStatus: %v", err)
	}
	rolls, err := svc.ListRollouts(t.Context(), owner, ListOptions{FirmwareID: created.ID})
	if err != nil || len(rolls) != 1 || rolls[0].Status != RolloutFailed || rolls[0].CompletedCount != 1 || rolls[0].FailedCount != 1 || rolls[0].ProgressPercent != 100 {
		t.Fatalf("rollout after 1 completed + 1 failed: %+v %v", rolls, err)
	}

	// Retry on failed d2 succeeds, bumps device version, and preserves canceled rollout status
	if _, err := pool.Exec(t.Context(), `UPDATE "firmware_rollouts" SET "status" = 'canceled' WHERE "id" = $1`, rollout.ID); err != nil {
		t.Fatalf("cancel rollout: %v", err)
	}
	if err := svc.RecordStatus(t.Context(), DeviceIdentity{OwnerID: owner, DeviceID: d2}, rollout.ID, StatusInput{Status: Completed}); err != nil {
		t.Fatalf("retry completed RecordStatus: %v", err)
	}
	rolls, err = svc.ListRollouts(t.Context(), owner, ListOptions{Status: string(Canceled)})
	if err != nil || len(rolls) != 1 || rolls[0].Status != Canceled || rolls[0].CompletedCount != 2 || rolls[0].FailedCount != 0 {
		t.Fatalf("rollout after retry on canceled: %+v %v", rolls, err)
	}
	for _, devID := range []string{d1, d2} {
		rows, err := pool.Query(t.Context(), `SELECT "firmware_version" FROM "iot_devices" WHERE "id" = $1`, devID)
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "2.0.0" {
			t.Fatalf("device %s firmware_version not bumped: %+v %v", devID, rows.Values, err)
		}
	}
}
