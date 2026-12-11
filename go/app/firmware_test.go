package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/resources/firmware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteFirmwareHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-firmware.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite firmware fixture")
	}
	firmwareHTTP(t, pool, "")
}

func TestPostgreSQLFirmwareHTTP(t *testing.T) {
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not initialize PostgreSQL firmware fixture")
	}
	firmwareHTTP(t, pool, dsn)
}

type fixtureFirmwareInventory struct {
	firmware.SQLInventory
	fail       atomic.Bool
	failDevice string
}

func (x *fixtureFirmwareInventory) Enqueue(ctx context.Context, tx database.DataStore, device firmware.DeviceIdentity, command firmware.Command, now time.Time) (database.Record, error) {
	if device.DeviceID == x.failDevice && x.fail.Load() {
		return nil, errors.New("synthetic command failure")
	}
	return x.SQLInventory.Enqueue(ctx, tx, device, command, now)
}

func firmwareHTTP(t *testing.T, pool database.Pool, dsn string) {
	const root = "/api/firmware"
	ctx := t.Context()
	for _, statement := range []string{
		`CREATE TABLE "iot_devices" ("id" UUID PRIMARY KEY, "owner_id" UUID NOT NULL, "firmware_version" TEXT, "updated_at" TIMESTAMPTZ)`,
		`CREATE TABLE "fleets" ("id" UUID PRIMARY KEY, "owner_id" UUID NOT NULL)`,
		`CREATE TABLE "fleet_memberships" ("fleet_id" UUID NOT NULL, "device_id" UUID NOT NULL)`,
		`CREATE TABLE "device_commands" ("id" UUID PRIMARY KEY, "device_id" UUID NOT NULL, "command_type" TEXT NOT NULL,
			"payload" JSONB NOT NULL, "priority" TEXT, "status" TEXT, "result" JSONB, "error_message" TEXT,
			"acknowledged_at" TIMESTAMPTZ, "completed_at" TIMESTAMPTZ, "created_at" TIMESTAMPTZ, "updated_at" TIMESTAMPTZ)`,
	} {
		if _, err := pool.Exec(ctx, statement); err != nil {
			t.Fatal("could not initialize the application's device and fleet tables")
		}
	}
	aID, bID, cID, fleet := randomID(), randomID(), randomID(), randomID()
	inventory := &fixtureFirmwareInventory{failDevice: max(aID, bID)}
	fixtureTokens := make(map[string]firmware.DeviceIdentity)
	var broadcasts atomic.Int32
	expectedCommands := 2
	var seconds atomic.Int64
	start := time.Now()
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceFirmware}, FirmwareInventory: inventory,
		Clock: func() time.Time { return start.Add(time.Duration(seconds.Add(1)) * time.Second) },
		FirmwareDeviceAuth: func(r *http.Request) (firmware.DeviceIdentity, error) {
			device, ok := fixtureTokens[r.Header.Get("Authorization")]
			if !ok {
				return firmware.DeviceIdentity{}, errors.New("unrecognized fixture credential")
			}
			return device, nil
		},
		Realtime: messageBroadcast(func(ctx context.Context, room, event string, _ any) error {
			commandRows, err := pool.Query(ctx, `SELECT "id" FROM "device_commands"`)
			if err != nil || len(commandRows.Values) != expectedCommands || !strings.HasSuffix(room, aID) && !strings.HasSuffix(room, bID) ||
				event != "rollout" && event != "command" {
				t.Error("firmware broadcast happened before commit or escaped its target")
			}
			broadcasts.Add(1)
			return nil
		}),
	})
	owner, ownerID := f.signup("go-firmware-owner")
	other, otherID := f.signup("go-firmware-outsider")
	fixtureTokens["Bearer go-device-a"] = firmware.DeviceIdentity{OwnerID: ownerID, DeviceID: aID}
	fixtureTokens["Bearer go-device-b"] = firmware.DeviceIdentity{OwnerID: ownerID, DeviceID: bID}
	fixtureTokens["Bearer go-device-wrong-owner"] = firmware.DeviceIdentity{OwnerID: otherID, DeviceID: aID}
	for _, device := range []struct{ id, owner string }{{aID, ownerID}, {bID, ownerID}, {cID, otherID}} {
		if _, err := pool.Exec(ctx, `INSERT INTO "iot_devices" ("id","owner_id","firmware_version") VALUES ($1,$2,'go-old')`, device.id, device.owner); err != nil {
			t.Fatal("could not establish scoped device fixture")
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO "fleets" ("id","owner_id") VALUES ($1,$2)`, fleet, ownerID); err != nil {
		t.Fatal("could not create the fixture fleet")
	}
	for _, id := range []string{bID, cID} {
		if _, err := pool.Exec(ctx, `INSERT INTO "fleet_memberships" ("fleet_id","device_id") VALUES ($1,$2)`, fleet, id); err != nil {
			t.Fatal("could not create the scoped and deliberately stale fleet memberships")
		}
	}
	f.call(401, "GET", root, "", "")
	f.call(400, "GET", root+"?limit=501", owner, "")
	f.call(400, "GET", root+"?limit=1&limit=2", owner, "")
	f.call(400, "GET", root+"?status=draft&status=published", owner, "")
	f.call(400, "GET", root+"/rollouts/list?status=draft", owner, "")
	f.call(200, "GET", root+"?page=0b1&limit=%EF%BB%BF0x1", owner, "")
	f.call(400, "POST", root, owner, `{"version":"go-test","device_type":"go-test","file_size":"-1"}`)
	f.call(400, "POST", root, owner, `{"version":"go-test","device_type":"go-test","file_size":"0x1_00"}`)
	var rejection struct {
		Error  string             `json:"error"`
		Errors []validation.Issue `json:"errors"`
	}
	invalid := f.call(400, "POST", root, owner, `{"version":"","device_type":null,"file_size":true,"download_url":"go-relative"}`)
	if json.Unmarshal(invalid.Body.Bytes(), &rejection) != nil || rejection.Error != "Validation failed" ||
		len(rejection.Errors) != 3 || rejection.Errors[0].Field != "version" || rejection.Errors[0].Code != "too_small" ||
		rejection.Errors[1].Field != "device_type" || rejection.Errors[1].Code != "invalid_type" ||
		rejection.Errors[2].Field != "download_url" || rejection.Errors[2].Code != "invalid_format" {
		t.Fatal("firmware validation did not keep the shape or order of the published diagnostics")
	}
	var version firmware.Version
	result := f.call(201, "POST", root, owner, `{"owner_id":"`+otherID+`","version":"go-v2","device_type":"go-probe",`+
		`"download_url":"https://example.test/go-probe.bin","file_size":"\ufeff0x100","checksum":"go-synthetic-checksum","status":"published"}`)
	if json.Unmarshal(result.Body.Bytes(), &version) != nil || version.OwnerID != ownerID || !isID(version.ID) ||
		version.Status != firmware.Draft || version.FileSize != 256 || version.ReleasedAt != nil || version.DownloadURL == nil {
		t.Fatal("firmware creation did not preserve owner isolation, URL, extent or draft default")
	}
	versionPath := root + "/" + version.ID
	uppercaseVersionPath := root + "/" + strings.ToUpper(version.ID)
	f.call(404, "GET", versionPath, other, "")
	f.call(200, "GET", uppercaseVersionPath, owner, "")
	f.call(404, "POST", versionPath+"/publish", other, "")
	f.call(404, "PUT", versionPath, other, `{"release_notes":"Go forged release"}`)
	if json.Unmarshal(f.call(200, "PUT", uppercaseVersionPath, owner, `{"release_notes":"Go release notes","file_size":256,"version":"go-forged"}`).Body.Bytes(), &version) != nil ||
		version.Version != "go-v2" || version.ReleaseNotes != "Go release notes" {
		t.Fatal("version patch changed immutable identity or discarded release notes")
	}
	f.call(200, "PUT", versionPath, owner, `{"file_size":null}`)
	if json.Unmarshal(f.call(200, "GET", versionPath, owner, "").Body.Bytes(), &version) != nil || version.FileSize != 0 {
		t.Fatal("an explicit null firmware extent was not coerced and persisted as zero")
	}
	explicit := `{"firmware_id":"` + strings.ToUpper(version.ID) + `","device_ids":["` + strings.ToUpper(aID) + `","` + aID + `","` + cID +
		`"],"fleet_id":"` + strings.ToUpper(fleet) + `","strategy":"canary"}`
	f.call(400, "POST", root+"/rollouts", owner, explicit)
	if json.Unmarshal(f.call(200, "POST", versionPath+"/publish", owner, "").Body.Bytes(), &version) != nil ||
		version.Status != firmware.Published || version.ReleasedAt == nil || *version.ReleasedAt != version.UpdatedAt {
		t.Fatal("publishing did not persist release state and date")
	}
	f.call(404, "POST", root+"/rollouts", other, explicit)
	f.call(400, "POST", root+"/rollouts", owner, `{"firmware_id":"`+version.ID+`","device_ids":["`+cID+`"]}`)
	inventory.fail.Store(true)
	f.call(500, "POST", root+"/rollouts", owner, explicit)
	for _, table := range []string{"firmware_rollouts", "firmware_update_tasks", "device_commands"} {
		rows, err := pool.Query(ctx, `SELECT "id" FROM "`+table+`"`)
		if err != nil || len(rows.Values) != 0 {
			t.Fatal("command failure left a partial rollout")
		}
	}
	if broadcasts.Load() != 0 {
		t.Fatal("an uncommitted rollout broadcast to its targets")
	}
	inventory.fail.Store(false)
	var rollout firmware.Rollout
	result = f.call(201, "POST", root+"/rollouts", owner, explicit)
	if json.Unmarshal(result.Body.Bytes(), &rollout) != nil || rollout.Strategy != firmware.Canary || rollout.OwnerID != ownerID ||
		rollout.Status != firmware.Active || rollout.TargetCount != 2 || len(rollout.DeviceIDs) != 2 ||
		rollout.DeviceIDs[0] != aID || rollout.DeviceIDs[1] != bID || broadcasts.Load() != 4 {
		t.Fatal("rollout crossed device ownership or failed to deduplicate targets and dispatch")
	}
	commands, err := pool.Query(ctx, `SELECT "device_id", CAST("payload" AS TEXT) FROM "device_commands" WHERE "command_type"='firmware_update'`)
	if err != nil || len(commands.Values) != 2 {
		t.Fatal("expected two durable firmware update commands")
	}
	for _, row := range commands.Values {
		id := resourcewire.ID(row[0])
		raw, _ := row[1].(string)
		var command firmware.Command
		if json.Unmarshal([]byte(raw), &command) != nil || id != aID && id != bID || command.Version != "go-v2" ||
			command.RolloutID != rollout.ID || command.FirmwareID != version.ID || command.Checksum == nil {
			t.Fatal("firmware update command did not preserve the target or payload")
		}
	}
	if response := f.call(200, "GET", root+"/rollouts/list", other, ""); response.Body.String() != "[]" {
		t.Fatal("rollout list exposed another owner")
	}
	reportPath := root + "/rollouts/" + strings.ToUpper(rollout.ID) + "/devices/"
	checkReport := func(code int, device, token, body string) {
		t.Helper()
		response := f.call(code, http.MethodPost, reportPath+device+"/status", token, body)
		if response.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("firmware report HTTP %d was missing Cache-Control: no-store", code)
		}
	}
	checkReport(401, aID, owner, `{"status":"completed"}`)
	checkReport(403, aID, "go-device-b", `{"status":"completed"}`)
	checkReport(404, aID, "go-device-wrong-owner", `{"status":"completed"}`)
	checkReport(400, aID, "go-device-a", `{"status":"go-forged"}`)
	checkReport(200, aID, "go-device-a", `{"status":"in_progress"}`)
	codes := make(chan int, 3)
	gate := make(chan struct{})
	report := func(device, token, data string) {
		<-gate
		request := httptest.NewRequest(http.MethodPost, reportPath+device+"/status", strings.NewReader(data))
		request.Header.Set("Authorization", "Bearer "+token)
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		f.runtime.ServeHTTP(response, request)
		codes <- response.Code
	}
	go report(aID, "go-device-a", `{"status":"completed"}`)
	go report(aID, "go-device-a", `{"status":"completed"}`)
	go report(bID, "go-device-b", `{"status":"failed","error_message":"Go fixture rejected update"}`)
	close(gate)
	for range 3 {
		if status := <-codes; status != 200 {
			t.Fatalf("concurrent device status returned HTTP %d", status)
		}
	}
	var listed []firmware.Rollout
	if json.Unmarshal(f.call(200, "GET", root+"/rollouts/list?status=failed&firmware_id="+strings.ToUpper(version.ID), owner, "").Body.Bytes(), &listed) != nil ||
		len(listed) != 1 || listed[0].CompletedCount != 1 || listed[0].FailedCount != 1 || listed[0].Status != firmware.RolloutFailed ||
		listed[0].ProgressPercent != 100 {
		t.Fatal("concurrent or replayed reports corrupted rollout progress")
	}
	for _, device := range []struct{ id, version string }{{aID, "go-v2"}, {bID, "go-old"}, {cID, "go-old"}} {
		rows, err := pool.Query(ctx, `SELECT "firmware_version" FROM "iot_devices" WHERE "id"=$1`, device.id)
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != device.version {
			t.Fatal("reported completion changed the wrong device version")
		}
	}
	taskBefore, err := pool.Query(ctx, `SELECT "completed_at" FROM "firmware_update_tasks" WHERE "rollout_id" = $1 AND "device_id" = $2`, rollout.ID, bID)
	if err != nil || len(taskBefore.Values) != 1 || taskBefore.Values[0][0] == nil {
		t.Fatal("the original failed report did not record its completion time")
	}
	if _, err := pool.Exec(ctx, `UPDATE "firmware_rollouts" SET "status" = 'canceled' WHERE "id" = $1`, rollout.ID); err != nil {
		t.Fatal("could not cancel the firmware rollout fixture")
	}
	checkReport(200, aID, "go-device-a", `{"status":"failed","error_message":"Go delayed report"}`)
	checkReport(200, bID, "go-device-b", `{"status":"completed"}`)
	canceled := f.call(200, "GET", root+"/rollouts/list?status=canceled", owner, "")
	if json.Unmarshal(canceled.Body.Bytes(), &listed) != nil || len(listed) != 1 ||
		listed[0].Status != firmware.Canceled || listed[0].CompletedCount != 2 || listed[0].FailedCount != 0 || listed[0].ProgressPercent != 100 {
		t.Fatal("delivery reports did not preserve cancellation and account for the successful retry")
	}
	taskAfter, err := pool.Query(ctx, `SELECT "completed_at" FROM "firmware_update_tasks" WHERE "rollout_id" = $1 AND "device_id" = $2`, rollout.ID, bID)
	if err != nil || len(taskAfter.Values) != 1 || resourcewire.Time(taskAfter.Values[0][0]) != resourcewire.Time(taskBefore.Values[0][0]) {
		t.Fatal("a successful retry changed the original completion timestamp")
	}
	installed, err := pool.Query(ctx, `SELECT "firmware_version" FROM "iot_devices" WHERE "id" = $1`, bID)
	if err != nil || len(installed.Values) != 1 || installed.Values[0][0] != "go-v2" {
		t.Fatal("the retried successful installation did not update the device")
	}
	if _, err := pool.Exec(ctx, `UPDATE "iot_devices" SET "owner_id" = $1 WHERE "id" = $2`, otherID, bID); err != nil {
		t.Fatal("could not reassign the device for the stale-token fixture")
	}
	checkReport(404, bID, "go-device-b", `{"status":"failed"}`)
	t.Run("invalid_fleet_reference", func(t *testing.T) {
		fixture := f
		fixture.t = t
		withoutTargets := fixture.call(400, "POST", root+"/rollouts", owner,
			`{"firmware_id":"`+version.ID+`","fleet_id":"go-invalid-fleet"}`)
		if !strings.Contains(withoutTargets.Body.String(), "At least one owned device id") {
			t.Fatal("a malformed fleet reference did not produce the no-targets error")
		}
		expectedCommands++
		result := fixture.call(201, "POST", root+"/rollouts", owner,
			`{"firmware_id":"`+version.ID+`","fleet_id":"go-invalid-fleet","device_ids":["`+aID+`","`+cID+`"]}`)
		var direct firmware.Rollout
		if json.Unmarshal(result.Body.Bytes(), &direct) != nil || direct.FleetID != nil || direct.TargetCount != 1 ||
			len(direct.DeviceIDs) != 1 || direct.DeviceIDs[0] != aID || broadcasts.Load() != 6 {
			t.Fatal("a malformed fleet reference prevented dispatch to the explicitly selected owned device")
		}
	})
	if dsn != "" {
		t.Run("published_interoperability", func(t *testing.T) {
			f.t = t
			ready := publishedFirmwareState(t, dsn, ownerID, otherID, version.ID, rollout.ID, aID, bID)
			listing := root + "/rollouts/list?firmware_id=" + ready.FirmwareID
			if json.Unmarshal(f.call(200, "GET", listing, owner, "").Body.Bytes(), &listed) != nil ||
				len(listed) != 1 || listed[0].ID != ready.RolloutID || listed[0].Status != firmware.Active ||
				listed[0].TargetCount != 1 || listed[0].CompletedCount != 0 || listed[0].ProgressPercent != 0 {
				t.Fatal("Go did not recognize the rollout recorded by the published firmware service")
			}
			status, err := pool.Query(t.Context(), `SELECT "status", "completed_at" FROM "firmware_update_tasks" WHERE "rollout_id"=$1 AND "device_id"=$2`, ready.RolloutID, aID)
			if err != nil || len(status.Values) != 1 || status.Values[0][0] != "in_progress" || status.Values[0][1] != nil {
				t.Fatal("the published progress report did not persist the expected Go task state")
			}
			f.call(200, "POST", root+"/rollouts/"+ready.RolloutID+"/devices/"+aID+"/status", "go-device-a", `{"status":"completed"}`)
			if json.Unmarshal(f.call(200, "GET", listing, owner, "").Body.Bytes(), &listed) != nil || len(listed) != 1 ||
				listed[0].Status != firmware.RolloutCompleted || listed[0].CompletedCount != 1 || listed[0].ProgressPercent != 100 {
				t.Fatal("Go did not complete the published firmware rollout")
			}
			delivered, err := pool.Query(t.Context(), `SELECT "firmware_version" FROM "iot_devices" WHERE "id" = $1`, aID)
			if err != nil || len(delivered.Values) != 1 || delivered.Values[0][0] != "go-reference-next" {
				t.Fatal("the cross-runtime delivery did not install the published release")
			}
		})
	}
}
