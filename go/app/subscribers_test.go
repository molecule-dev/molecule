package app

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/subscriber"
)

func TestSQLiteSubscribersHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-subscribers.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	subscribersHTTP(t, pool)
}

func TestPostgreSQLSubscribersHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	schema := strings.ReplaceAll(subscriberSchema[0], `"metadata" TEXT`, `"metadata" JSONB`)
	if _, err := pool.Exec(t.Context(), schema); err != nil {
		t.Fatal("could not initialize the PostgreSQL JSONB subscriber fixture")
	}
	subscribersHTTP(t, pool)
}

func subscribersHTTP(t *testing.T, pool database.Pool) {
	const entries = "/api/subscribers"
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceSubscriber}})
	admin, id := f.signup("go-subscriber-admin")
	outsider, foreignID := f.signup("go-subscriber-outsider")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-subscriber-managers",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "subscriber"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+id, role.Name, "") != nil {
		t.Fatal("subscription management policy could not be assigned")
	}
	if allowed, err := access.Can(t.Context(), "user:"+foreignID, "manage", "subscriber", permissions.Evaluation{}); err != nil || allowed {
		t.Fatal("unprivileged fixture unexpectedly held the policy")
	}
	tokens, err := jwt.GetProvider(f.runtime.Registry())
	if err != nil {
		t.Fatal("subscriber fixture has no session signer")
	}
	session, err := tokens.Verify(outsider, time.Now())
	if err != nil {
		t.Fatal("subscriber fixture session could not be verified")
	}
	for _, fixture := range []struct {
		claims *jwt.AuthorizationClaims
		status int
	}{
		{&jwt.AuthorizationClaims{IsAdmin: true}, 200},
		{&jwt.AuthorizationClaims{Role: "admin"}, 200},
		{&jwt.AuthorizationClaims{Roles: []string{"support", "admin"}}, 200},
		{&jwt.AuthorizationClaims{Permissions: []string{"admin"}}, 200},
		{&jwt.AuthorizationClaims{Permissions: []string{subscriber.AdminPermission}}, 200},
		{&jwt.AuthorizationClaims{Permissions: []string{"status:manage"}}, 403},
	} {
		session.Authorization = fixture.claims
		token, err := tokens.Sign(session)
		if err != nil {
			t.Fatal("could not sign subscriber fixture authorization")
		}
		f.call(fixture.status, "GET", entries, token, "")
	}
	request := `{"channel":"email","address":"go-recipient@example.com","topic":"go-incidents","metadata":{"origin":"go-test"}}`
	f.call(401, "GET", entries, "", "")
	f.call(401, "POST", entries, "", request)
	f.call(403, "POST", entries, outsider, request)
	f.call(403, "POST", entries, outsider, `{"channel":"email","address":"go-recipient@example.com","isAdmin":true,"roles":["admin"]}`)
	f.call(403, "GET", entries, outsider, "")
	f.call(400, "POST", entries, admin, `{"channel":"invalid","address":"go-invalid"}`)
	f.call(400, "POST", entries, admin, `{"channel":"webhook","address":"file:///tmp/go-invalid"}`)
	f.call(400, "POST", entries, admin, `{"channel":"email","address":"go-recipient\u00a0@example.com"}`)
	f.call(400, "GET", entries+"?status=invalid", admin, "")
	f.call(400, "GET", entries+"?status=", admin, "")
	f.call(400, "GET", entries+"?channel=email&channel=sms", admin, "")
	f.call(400, "GET", entries+"?channel=", admin, "")
	var defaults subscriber.Page
	if err := json.Unmarshal(f.call(200, "GET", entries+"?page=NaN&limit=unknown", admin, "").Body.Bytes(), &defaults); err != nil ||
		defaults.Page != 1 || defaults.Limit != 20 {
		t.Fatal("invalid pagination did not use the public defaults")
	}
	var created subscriber.Created
	response := f.call(201, "POST", entries, admin, request)
	if err := json.Unmarshal(response.Body.Bytes(), &created); err != nil || created.Subscriber.Status != subscriber.Pending ||
		!isID(created.Subscriber.ID) || created.Subscriber.Metadata == nil || created.ConfirmToken == created.UnsubscribeToken ||
		len(created.ConfirmToken) != 43 || len(created.UnsubscribeToken) != 43 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("subscriber creation did not mint independent no-store tokens, pending status and metadata")
	}
	f.call(409, "POST", entries, admin, request)
	path := entries + "/" + created.Subscriber.ID
	f.call(403, "GET", path, outsider, "")
	f.call(403, "DELETE", path, outsider, "")
	record := f.call(200, "GET", path, admin, "").Body.String()
	if strings.Contains(record, created.ConfirmToken) || strings.Contains(record, created.UnsubscribeToken) {
		t.Fatal("subscriber admin read returned a credential")
	}
	var page subscriber.Page
	if err := json.Unmarshal(f.call(200, "GET", entries+"?channel=email&status=pending&topic=go-incidents&limit=1", admin, "").Body.Bytes(), &page); err != nil ||
		len(page.Data) != 1 || page.Total != 1 || page.Limit != 1 || page.Data[0].ID != created.Subscriber.ID {
		t.Fatal("subscriber listing did not filter and paginate the admin's entries")
	}
	store := pool.(database.Stores).DataStore()
	row, err := store.FindByID(t.Context(), "subscribers", created.Subscriber.ID)
	if err != nil || row == nil {
		t.Fatal("subscriber persistence row was unavailable")
	}
	for name, plain := range map[string]string{"confirmToken": created.ConfirmToken, "unsubscribeToken": created.UnsubscribeToken} {
		stored, ok := row[name].(string)
		if !ok || stored == plain || !strings.HasPrefix(stored, "sha256:") {
			t.Fatal("subscriber credential was persisted in recoverable plaintext")
		}
	}
	tokenCall := func(status int, method, operation, plaintext string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, entries+"/"+operation+"/"+plaintext, nil)
		recorder := httptest.NewRecorder()
		f.runtime.ServeHTTP(recorder, req)
		// Avoid printing URLs containing capabilities in a failing test.
		if recorder.Code != status || recorder.Header().Get("Referrer-Policy") != "no-referrer" ||
			recorder.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s returned %d, want %d with no-store and no-referrer headers", operation, recorder.Code, status)
		}
		return recorder
	}
	read := func(body []byte) subscriber.Subscriber {
		t.Helper()
		var result subscriber.Subscriber
		if err := json.Unmarshal(body, &result); err != nil || !isID(result.ID) {
			t.Fatal("public subscriber response did not contain its wire fields")
		}
		return result
	}
	tokenCall(404, "GET", "confirm", created.UnsubscribeToken)
	tokenCall(404, "POST", "unsubscribe", created.ConfirmToken)
	confirmed := read(tokenCall(200, "GET", "confirm", created.ConfirmToken).Body.Bytes())
	if confirmed.Status != subscriber.Confirmed || confirmed.ConfirmedAt == nil || confirmed.UnsubscribedAt != nil {
		t.Fatal("confirmation did not transition the subscriber")
	}
	if again := read(tokenCall(200, "GET", "confirm", created.ConfirmToken).Body.Bytes()); again.UpdatedAt != confirmed.UpdatedAt {
		t.Fatal("repeated confirmation did not preserve the first result")
	}
	optedOut := read(tokenCall(200, "POST", "unsubscribe", created.UnsubscribeToken).Body.Bytes())
	if optedOut.Status != subscriber.Unsubscribed || optedOut.ConfirmedAt == nil || optedOut.UnsubscribedAt == nil ||
		*optedOut.ConfirmedAt != *confirmed.ConfirmedAt {
		t.Fatal("unsubscribe lost the previous state or did not record its timestamp")
	}
	if again := read(tokenCall(200, "POST", "unsubscribe", created.UnsubscribeToken).Body.Bytes()); again.UpdatedAt != optedOut.UpdatedAt {
		t.Fatal("repeat opt-out changed the audit timestamp")
	}
	tokenCall(409, "GET", "confirm", created.ConfirmToken)
	f.call(409, "POST", entries, admin, request)

	opaque := func() string {
		t.Helper()
		bytes := [32]byte{}
		if _, err := rand.Read(bytes[:]); err != nil {
			t.Fatal("could not make legacy credential fixture")
		}
		return base64.RawURLEncoding.EncodeToString(bytes[:])
	}
	legacyID, confirmLegacy, optOutLegacy := uuid.New(), opaque(), opaque()
	if _, err := store.Create(t.Context(), "subscribers", database.Record{"id": legacyID, "channel": "sms",
		"address": "+15005550006", "status": "pending", "confirmToken": confirmLegacy, "unsubscribeToken": optOutLegacy,
		"topic": "go-legacy", "metadata": `{"origin":"go-existing"}`,
		"createdAt": time.Now().UTC(), "updatedAt": time.Now().UTC()}); err != nil {
		t.Fatal("could not create pre-existing TypeScript subscription fixture")
	}
	const browsers = 4
	var requests sync.WaitGroup
	var replies [browsers]*httptest.ResponseRecorder
	for index := range replies {
		requests.Go(func() {
			replies[index] = httptest.NewRecorder()
			f.runtime.ServeHTTP(replies[index], httptest.NewRequest("GET", entries+"/confirm/"+confirmLegacy, nil))
		})
	}
	requests.Wait()
	var confirmedAt string
	for _, reply := range replies {
		if reply.Code != 200 {
			t.Fatalf("concurrent confirmation of a pre-existing subscriber returned %d", reply.Code)
		}
		legacy := read(reply.Body.Bytes())
		if legacy.ID != legacyID || legacy.Status != subscriber.Confirmed || legacy.ConfirmedAt == nil ||
			!strings.Contains(string(legacy.Metadata), "go-existing") {
			t.Fatal("legacy confirmation did not retain the subscription state and metadata")
		}
		if confirmedAt != "" && *legacy.ConfirmedAt != confirmedAt {
			t.Fatal("concurrent use of a legacy token changed the confirmation timestamp")
		}
		confirmedAt = *legacy.ConfirmedAt
	}
	optOut := read(tokenCall(200, "POST", "unsubscribe", optOutLegacy).Body.Bytes())
	if optOut.Status != subscriber.Unsubscribed || optOut.ConfirmedAt == nil || *optOut.ConfirmedAt != confirmedAt {
		t.Fatal("the legacy unsubscribe token stopped working after confirmation migrated")
	}
	legacyRow, err := store.FindByID(t.Context(), "subscribers", legacyID)
	if err != nil || legacyRow == nil {
		t.Fatal("legacy subscriber could not be inspected after migration")
	}
	for _, column := range []string{"confirmToken", "unsubscribeToken"} {
		stored, ok := legacyRow[column].(string)
		if !ok || !strings.HasPrefix(stored, "sha256:") {
			t.Fatal("legacy subscriber credential remained recoverable after use")
		}
	}
	f.call(204, "DELETE", path, admin, "")
	f.call(404, "GET", path, admin, "")
	tokenCall(404, "POST", "unsubscribe", created.UnsubscribeToken)
}
