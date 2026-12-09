package app

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/core/database"
	center "github.com/molecule-dev/molecule/go/core/notificationcenter"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/notificationpreferences"
)

func TestSQLiteNotificationsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-notifications.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	notificationsHTTP(t, pool)
}

func TestPostgreSQLNotificationsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	notificationsHTTP(t, pool)
}

func notificationsHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	t.Cleanup(func() { _ = pool.Close() })
	passwords, err := bcrypt.New(4)
	if err != nil {
		t.Fatal(err)
	}
	runtime, err := New(t.Context(), Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Passwords: passwords,
		Resources: []Resource{ResourceUser, ResourceNotification, ResourceNotificationPreferences}})
	if err != nil {
		t.Fatal(err)
	}
	call := func(status int, method, path, token, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		response := httptest.NewRecorder()
		runtime.ServeHTTP(response, req)
		if response.Code != status {
			t.Errorf("%s %s returned %d, want %d", method, path, response.Code, status)
		}
		return response
	}
	signup := func(name string) (string, string) {
		t.Helper()
		response := call(201, "POST", "/api/users", "", fmt.Sprintf(`{"username":%q,"password":"go-fixture-passphrase"}`, name))
		var user struct {
			AccessToken string
			Props       struct{ ID string }
		}
		if err := json.Unmarshal(response.Body.Bytes(), &user); err != nil || user.AccessToken == "" || !isID(user.Props.ID) {
			t.Fatal("test owner did not authenticate")
		}
		return user.AccessToken, user.Props.ID
	}
	const notices = "/api/notifications"
	const preferences = "/api/me/notification-preferences"
	owner, ownerID := signup("go-notices-owner")
	outsider, outsiderID := signup("go-notices-outsider")
	registry := runtime.Registry()
	if !center.HasProvider(registry) || center.HasProvider(new(bond.Registry)) {
		t.Fatal("application notifications provider was not bonded")
	}
	for _, route := range []struct{ method, path string }{
		{"GET", notices}, {"GET", notices + "/unread-count"}, {"GET", notices + "/preferences"},
		{"PUT", notices + "/preferences"}, {"POST", notices + "/read-all"},
		{"POST", notices + "/go-notice/read"}, {"DELETE", notices + "/go-notice"},
	} {
		if response := call(401, route.method, route.path, "", ""); response.Body.String() != `{"error":"Unauthorized"}` {
			t.Errorf("%s %s authentication error shape changed", route.method, route.path)
		}
	}
	inbox := func(token, query string) center.Page {
		t.Helper()
		var page center.Page
		if err := json.Unmarshal(call(200, "GET", notices+query, token, "").Body.Bytes(), &page); err != nil || page.Items == nil {
			t.Fatal("notification endpoint did not return the paginated envelope")
		}
		return page
	}
	unread := func(token string) int64 {
		t.Helper()
		var result struct{ Count int64 }
		if err := json.Unmarshal(call(200, "GET", notices+"/unread-count", token, "").Body.Bytes(), &result); err != nil {
			t.Fatal("unread count endpoint did not return count")
		}
		return result.Count
	}
	ctx := t.Context()
	notice := center.Create{Type: "go-alert", Title: "Go alert", Body: "isolated fixture",
		Data:     map[string]any{"visible": true, "nested": map[string]any{"value": "go-fixture"}},
		Channels: []center.Channel{center.InApp},
	}
	sent, err := center.SendBulk(ctx, registry, []center.Bulk{{UserID: ownerID, Notification: notice}, {UserID: outsiderID, Notification: notice}})
	if err != nil || len(sent) != 2 || !isID(sent[0].ID) || sent[0].UserID != ownerID {
		t.Fatalf("database did not create its notification fixture: %v", err)
	}
	invalid := notice
	invalid.Channels = []center.Channel{"unknown"}
	if _, err := center.SendBulk(ctx, registry, []center.Bulk{{UserID: ownerID, Notification: notice}, {UserID: ownerID, Notification: invalid}}); err == nil {
		t.Fatal("invalid notification batch did not roll back")
	}
	path := notices + "/" + sent[0].ID
	if response := call(404, "POST", path+"/read", outsider, ""); response.Body.String() != `{"error":"Not Found"}` {
		t.Fatal("wrong owner could distinguish an existing notification")
	}
	call(404, "DELETE", path, outsider, "")
	call(404, "DELETE", notices+"/go-invalid-id", owner, "")
	if unread(owner) != 1 || unread(outsider) != 1 {
		t.Fatal("failed batch or foreign mutations changed unread counts")
	}
	page := inbox(owner, "?read=false&type=go-alert&limit=1")
	if page.Limit != 1 || page.Total != 1 || len(page.Items) != 1 || page.Items[0].Read ||
		page.Items[0].Data["visible"] != true || page.Items[0].ID != sent[0].ID || page.Items[0].CreatedAt == "" {
		t.Fatal("filtered notification list differed from sent data")
	}
	for _, test := range []struct {
		query                 string
		limit, offset, length int
	}{
		{"?limit=0x2&offset=0b1", 2, 1, 0},
		{"?limit=2&limit=4&read=true&read=false", 50, 0, 1},
		{"?limit=1_0&offset=Infinity", 50, 0, 1},
		{"?limit=%EF%BB%BF&offset=-2", 1, 0, 1},
		{"?limit=1e3&offset=1.9", 500, 1, 0},
		{"?type=go-alert&type=go-other", 50, 0, 0},
	} {
		page := inbox(owner, test.query)
		if page.Limit != test.limit || page.Offset != test.offset || len(page.Items) != test.length {
			t.Errorf("pagination or filter changed for %s", test.query)
		}
	}
	call(204, "POST", path+"/read", owner, "")
	if page := inbox(owner, "?read=true"); page.Total != 1 || len(page.Items) != 1 || !page.Items[0].Read {
		t.Fatal("read receipt did not change notification state")
	}
	call(204, "POST", notices+"/read-all", outsider, "")
	if unread(owner) != 0 || unread(outsider) != 0 {
		t.Fatal("read-all did not clear the owner's unread counter")
	}
	call(204, "DELETE", path, owner, "")
	if page := inbox(owner, "?offset=0&limit=garbage"); page.Total != 0 || page.Limit != 50 {
		t.Fatal("deleted notification was still visible or fallback page size changed")
	}
	item, err := center.Send(ctx, registry, ownerID, notice)
	if err != nil || item.UserID != ownerID || !isID(item.ID) {
		t.Fatalf("notification center did not create a user-owned record: %v", err)
	}
	if page, err := center.GetAll(ctx, registry, ownerID, center.Query{Type: notice.Type}); err != nil || page.Total != 1 || len(page.Items) != 1 || page.Items[0].ID != item.ID {
		t.Fatalf("notification center lookup did not apply the owner or filter: %v", err)
	}
	if changed, err := center.MarkRead(ctx, registry, outsiderID, item.ID); err != nil || changed {
		t.Fatalf("notification center permitted a foreign owner to mark a record read: %v", err)
	}
	if removed, err := center.DeleteNotification(ctx, registry, outsiderID, item.ID); err != nil || removed {
		t.Fatalf("notification center permitted a foreign owner to delete a record: %v", err)
	}
	if changed, err := center.MarkRead(ctx, registry, ownerID, item.ID); err != nil || !changed {
		t.Fatalf("notification center did not mark the owner's record read: %v", err)
	}
	if err := center.MarkAllRead(ctx, registry, ownerID); err != nil {
		t.Fatal(err)
	}
	if count, err := center.GetUnreadCount(ctx, registry, ownerID); err != nil || count != 0 {
		t.Fatalf("notification center unread count diverged from the stored state: %v", err)
	}
	if removed, err := center.DeleteNotification(ctx, registry, ownerID, item.ID); err != nil || !removed {
		t.Fatalf("notification center did not delete the owner's record: %v", err)
	}

	var conversationPrefs center.Preferences
	if err := json.Unmarshal(call(200, "GET", notices+"/preferences", owner, "").Body.Bytes(), &conversationPrefs); err != nil ||
		!conversationPrefs.Email || !conversationPrefs.Push || conversationPrefs.SMS || conversationPrefs.Channels == nil {
		t.Fatal("notification center did not return fresh default preferences")
	}
	call(204, "PUT", notices+"/preferences", owner, `{"push":false,"channels":{"go-alert":false}}`)
	enabled := true
	if err := center.SetPreferences(ctx, registry, ownerID, center.PreferencesPatch{SMS: &enabled}); err != nil {
		t.Fatal(err)
	}
	for _, patch := range []string{`{"push":null}`, `{"channels":{"go-alert":null}}`, `{"email":"false"}`} {
		if body := call(400, "PUT", notices+"/preferences", owner, patch).Body.String(); body != `{"error":"Invalid notification preferences"}` {
			t.Fatal("malformed delivery preferences omitted their error message")
		}
	}
	got, err := center.GetPreferences(ctx, registry, ownerID)
	if err != nil || got.Push || !got.Email || !got.SMS || len(got.Channels) != 1 || got.Channels["go-alert"] {
		t.Fatal("partial notification center patches erased existing settings")
	}
	var writers sync.WaitGroup
	for _, patch := range []string{`{"push":false}`, `{"sms":true}`} {
		writers.Go(func() { call(204, "PUT", notices+"/preferences", outsider, patch) })
	}
	writers.Wait()
	got, err = center.GetPreferences(ctx, registry, outsiderID)
	if err != nil || got.Push || !got.SMS || !got.Email {
		t.Fatal("concurrent first preferences writes lost a channel setting")
	}

	typePrefs := func(token string) notificationpreferences.Preferences {
		t.Helper()
		var result struct {
			Preferences notificationpreferences.Preferences
		}
		if err := json.Unmarshal(call(200, "GET", preferences, token, "").Body.Bytes(), &result); err != nil || result.Preferences == nil {
			t.Fatal("notification preference resource did not return preferences")
		}
		return result.Preferences
	}
	if len(typePrefs(owner)) != 0 {
		t.Fatal("notification center preferences leaked into per-type preferences")
	}
	for _, invalid := range []string{
		`null`, `[]`, `42`, `true`, `"go-type"`, `{"":{}}`, `{"go-order":null}`, `{"go-order":[]}`,
		`{"go-order":{"email":null}}`, `{"go-order":{"email":"false"}}`, `{"go-order":{"fax":true}}`,
	} {
		if response := call(400, "PUT", preferences, owner, invalid); !strings.Contains(response.Body.String(), "notificationsPreferences.error.validationFailed") {
			t.Errorf("invalid per-type preference did not return its resource validation key: %s", invalid)
		}
	}
	if body := call(200, "PUT", preferences, owner, `{}`).Body.String(); body != `{"preferences":{}}` {
		t.Fatal("empty valid patch did not return a neutral map")
	}
	for _, patch := range []string{
		`{"go-order":{"email":false}}`, `{"go-order":{"push":false}}`,
		`{"go-activity":{"inApp":false}}`, `{"go-activity":{"sms":false}}`,
	} {
		writers.Go(func() { call(200, "PUT", preferences, owner, patch) })
	}
	writers.Wait()
	prefs := typePrefs(owner)
	if order := prefs["go-order"]; order[center.Email] || order[center.Push] || !order[center.SMS] || !order[center.InApp] {
		t.Fatal("concurrent notification patches did not merge or default on")
	}
	if activity := prefs["go-activity"]; activity[center.SMS] || activity[center.InApp] || !activity[center.Email] || !activity[center.Push] ||
		len(typePrefs(outsider)) != 0 {
		t.Fatal("notification preference isolation or defaults changed")
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	service := notificationpreferences.New(store, nil)
	if enabled, err := service.IsEnabled(ctx, ownerID, "go-order", center.Email); enabled || err != nil {
		t.Fatal("explicitly disabled notification channel was allowed")
	}
	if enabled, err := service.IsEnabled(ctx, ownerID, "go-new-type", center.Email); !enabled || err != nil {
		t.Fatal("missing channel preference did not default on")
	}
	updated, err := store.UpdateMany(ctx, "notifications_preferences", []database.Condition{
		{Field: "userId", Operator: database.Equal, Value: ownerID},
	}, database.Record{"preferences": `{"go-legacy":{"email":false}}`})
	if err != nil || updated.Affected != 1 {
		t.Fatal("seed a preference row from the TypeScript layout")
	}
	if enabled, err := service.IsEnabled(ctx, ownerID, "go-legacy", center.SMS); !enabled || err != nil {
		t.Fatal("a legacy partial row disabled an unspecified channel")
	}
	call(200, "PUT", preferences, owner, `{"go-legacy":{"push":false}}`)
	legacy := typePrefs(owner)["go-legacy"]
	if len(legacy) != 2 || legacy[center.Email] || legacy[center.Push] {
		t.Fatal("updating the legacy row changed omitted settings")
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE "notifications_preferences" RENAME TO "go_preferences_unavailable"`); err != nil {
		t.Fatal("make the isolated preference store unavailable")
	}
	defer func() {
		if _, err := pool.Exec(ctx, `ALTER TABLE "go_preferences_unavailable" RENAME TO "notifications_preferences"`); err != nil {
			t.Error("restore the isolated preference store")
		}
	}()
	if response := call(500, "GET", preferences, owner, ""); !strings.Contains(response.Body.String(), "notificationsPreferences.error.loadFailed") {
		t.Fatal("preference read failure lost its public error key")
	}
	if response := call(500, "PUT", preferences, owner, `{}`); !strings.Contains(response.Body.String(), "notificationsPreferences.error.updateFailed") {
		t.Fatal("preference update failure lost its public error key")
	}
}
