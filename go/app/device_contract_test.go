package app

import (
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/device"
)

func TestSQLiteDeviceResourceContract(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-device-contract.sqlite"))
	if err != nil {
		t.Fatal("could not open the SQLite device fixture")
	}
	deviceResourceContract(t, pool)
}

func TestPostgreSQLDeviceResourceContract(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open the PostgreSQL device fixture")
	}
	deviceResourceContract(t, pool)
}

func deviceResourceContract(t *testing.T, pool database.Pool) {
	t.Helper()
	ctx := t.Context()
	now := time.Date(2026, 12, 8, 10, 12, 13, 345_000_000, time.UTC)
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceDevice}, Clock: func() time.Time { return now }})
	token, user := fixture.signup("go-device-owner")
	otherToken, otherUser := fixture.signup("go-other-owner")
	service, err := bond.RequireSingleton[*device.Service](fixture.runtime.Registry(), device.Category)
	if err != nil {
		t.Fatal("the app did not publish its device service")
	}
	var identifiers [4]string
	var calls sync.WaitGroup
	for i := range identifiers {
		calls.Go(func() {
			id, err := service.CreateOrUpdate(ctx, user, "go-tablet")
			if err != nil {
				t.Error("could not register the isolated device")
			}
			identifiers[i] = id
		})
	}
	calls.Wait()
	id := identifiers[0]
	if !isID(id) || !slices.Equal(identifiers[:], []string{id, id, id, id}) {
		t.Fatal("concurrent registration assigned multiple ids to the same owner's device")
	}
	otherID, err := service.CreateOrUpdate(ctx, otherUser, "go-tablet")
	if err != nil || otherID == id {
		t.Fatal("device names were shared across accounts")
	}
	path := "/api/devices/" + id
	fixture.call(401, "GET", path, otherToken, "")
	fixture.call(401, "PATCH", path, otherToken, `{"name":"go-forged"}`)
	fixture.call(400, "PATCH", path, token, `{"pushPlatform":"unsupported"}`)
	fixture.call(400, "PATCH", path, token, `{"hasPushSubscription":null}`)
	fixture.call(400, "PATCH", path, token, `{"pushSubscription":{"keys":{"auth":false}}}`)
	propsFrom := func(response *httptest.ResponseRecorder) object {
		t.Helper()
		var body struct{ Props object }
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || len(body.Props) == 0 {
			t.Fatal("device route did not return props")
		}
		return body.Props
	}
	props := propsFrom(fixture.call(200, "PATCH", path, token, `{"pushPlatform":"fcm","hasPushSubscription":true,"pushSubscription":{"registrationId":"go-fcm-fixture","registrationType":"FCM","ignored":true},"userId":"go-forged"}`))
	subscription, _ := props["pushSubscription"].(object)
	if len(props) != 4 || props["updatedAt"] != now.Format("2006-01-02T15:04:05.000Z") ||
		len(subscription) != 2 || subscription["registrationType"] != "FCM" {
		t.Fatal("PATCH did not return only the validated changes and timestamp")
	}
	bindings, err := service.GetWithPushSubscription(ctx, user)
	if err != nil || len(bindings) != 1 || bindings[0].ID != id || bindings[0].PushPlatform != "fcm" ||
		string(bindings[0].PushSubscription) != `{"registrationId":"go-fcm-fixture","registrationType":"FCM"}` {
		t.Fatal("push lookup lost the owner's validated native subscription")
	}
	if bindings, err := service.GetWithPushSubscription(ctx, otherUser); err != nil || len(bindings) != 0 {
		t.Fatal("push lookup included another account's device")
	}
	t.Run("web push", func(t *testing.T) {
		const endpoint = "https://go-push.example.test/go-browser"
		props := propsFrom(fixture.call(200, "PATCH", path, token, `{"pushPlatform":"web","hasPushSubscription":true,"pushSubscription":{"endpoint":"`+endpoint+`","keys":{"p256dh":"go-public-key","auth":"go-auth-fixture"}}}`))
		if props["pushPlatform"] != "web" {
			t.Fatal("the device route did not return the web push platform")
		}
		bindings, err := service.GetWithPushSubscription(ctx, user)
		if err != nil || len(bindings) != 1 || bindings[0].ID != id || bindings[0].PushPlatform != "web" {
			t.Fatal("web push binding did not persist for the current device")
		}
		var browser struct {
			Endpoint string
			Keys     map[string]string
		}
		if err := json.Unmarshal(bindings[0].PushSubscription, &browser); err != nil || browser.Endpoint != endpoint || browser.Keys["p256dh"] != "go-public-key" || browser.Keys["auth"] != "go-auth-fixture" {
			t.Fatal("the persisted browser push subscription lost its endpoint or keys")
		}
	})
	props = propsFrom(fixture.call(200, "PATCH", path, token, `{"hasPushSubscription":false,"pushSubscription":null}`))
	if value, present := props["pushSubscription"]; !present || value != nil || props["hasPushSubscription"] != false {
		t.Fatal("the API did not preserve an explicit subscription clear")
	}
	now = now.Add(time.Hour)
	if err := service.UpdateLastSeen(ctx, id); err != nil {
		t.Fatal(err)
	}
	props = propsFrom(fixture.call(200, "GET", path, token, ""))
	if props["updatedAt"] != now.Format("2006-01-02T15:04:05.000Z") || props["pushSubscription"] != nil {
		t.Fatal("last-seen update or stored subscription clear did not persist")
	}
	var revocations []device.Revocation
	stop := service.OnRevoked(func(event device.Revocation) { revocations = append(revocations, event) })
	service.OnRevoked(func(device.Revocation) { panic("go-revocation-observer") })
	if err := service.DeleteOthersByUserID(ctx, user, otherID); err != nil || len(revocations) != 0 {
		t.Fatal("foreign retained device unexpectedly revoked the owner's devices")
	}
	fixture.call(200, "DELETE", path, token, "")
	if exists, err := service.Exists(ctx, id); err != nil || exists || !slices.Equal(revocations, []device.Revocation{{DeviceID: id, UserID: user}}) {
		t.Fatal("remote session revocation did not commit before notifying subscribers")
	}
	stop()
	if err := service.DeleteByUserID(ctx, otherUser); err != nil || len(revocations) != 1 {
		t.Fatal("unsubscribing did not remove the revocation callback")
	}
	fixture.call(401, "GET", "/api/devices", otherToken, "")
}
