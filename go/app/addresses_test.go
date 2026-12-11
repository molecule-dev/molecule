package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/address"
)

func TestSQLiteAddressHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-addresses.sqlite"))
	if err != nil {
		t.Fatal("could not open isolated SQLite database")
	}
	addressHTTP(t, pool, pool.(database.Stores).DataStore())
}

func TestPostgreSQLAddressHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL database")
	}
	addressHTTP(t, pool, pool.(database.Stores).DataStore())
}

type failAddressStore struct {
	database.TransactionalDataStore
}

type failAddressWrite struct{ database.DataStore }

func (s failAddressStore) WithinTransaction(ctx context.Context, fn func(context.Context, database.DataStore) error) error {
	return s.TransactionalDataStore.WithinTransaction(ctx, func(ctx context.Context, store database.DataStore) error {
		return fn(ctx, failAddressWrite{store})
	})
}

func (s failAddressWrite) Create(ctx context.Context, table string, values database.Record) (database.Mutation, error) {
	if table == "addresses" && values["label"] == "go-fail" {
		return database.Mutation{}, errors.New("test address write failed")
	}
	return s.DataStore.Create(ctx, table, values)
}

func addressHTTP(t *testing.T, pool database.Pool, store database.DataStore) {
	t.Helper()
	app, err := New(t.Context(), Config{Database: pool, DataStore: failAddressStore{store.(database.TransactionalDataStore)},
		JWTSecret: strings.Repeat("a", 40), Resources: []Resource{ResourceUser, ResourceAddress}})
	if err != nil {
		pool.Close()
		t.Fatal(err)
	}
	defer app.Close()
	call := func(method, path, token, body string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, path, strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		response := httptest.NewRecorder()
		app.ServeHTTP(response, request)
		return response
	}
	must := func(response *httptest.ResponseRecorder, status int, key string) {
		t.Helper()
		var details struct {
			ErrorKey string `json:"errorKey"`
		}
		if key != "" {
			_ = json.Unmarshal(response.Body.Bytes(), &details)
		}
		if response.Code != status || key != "" && details.ErrorKey != key {
			t.Fatalf("address response status %d and error key %q, want %d and %q", response.Code, details.ErrorKey, status, key)
		}
	}
	signup := func(name string) (string, string) {
		t.Helper()
		response := call("POST", "/api/users", "", fmt.Sprintf(`{"username":%q,"password":"go-fixture-passphrase"}`, name))
		must(response, 201, "")
		var user struct {
			AccessToken string
			Props       struct{ ID string }
		}
		if err := json.Unmarshal(response.Body.Bytes(), &user); err != nil || user.AccessToken == "" || !isID(user.Props.ID) {
			t.Fatal("test owner did not authenticate")
		}
		return user.AccessToken, user.Props.ID
	}
	decode := func(response *httptest.ResponseRecorder) address.Address {
		t.Helper()
		var item address.Address
		if err := json.Unmarshal(response.Body.Bytes(), &item); err != nil || !isID(item.ID) {
			t.Fatal("address response did not contain its public shape")
		}
		return item
	}
	list := func(token string) []address.Address {
		t.Helper()
		response := call("GET", "/api/addresses", token, "")
		must(response, 200, "")
		var body struct{ Data []address.Address }
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || body.Data == nil {
			t.Fatal("address list returned an invalid envelope")
		}
		return body.Data
	}
	create := func(label string, shipping, billing bool) string {
		return fmt.Sprintf(`{"label":%q,"recipientName":"Go Fixture","line1":"1 Example Road","city":"Test City","postalCode":"12345","countryIso":"us","userId":"ignored","isDefaultShipping":%t,"isDefaultBilling":%t}`, label, shipping, billing)
	}
	const path = "/api/addresses"
	owner, ownerID := signup("go-address-owner")
	other, _ := signup("go-address-other")
	must(call("GET", path, "", ""), 401, "")
	must(call("POST", path, owner, `{"countryIso":"1$"}`), 400, "address.error.validationFailed")
	must(call("POST", path, owner, `{"recipientName":null}`), 400, "address.error.validationFailed")
	malformed := call("POST", path, owner, `{"label":"","recipientName":null,"line1":"Go Example Road","city":false,"postalCode":"12345","countryIso":"abc","isDefaultShipping":"true"}`)
	must(malformed, 400, "address.error.validationFailed")
	var validation struct{ Error string }
	if err := json.Unmarshal(malformed.Body.Bytes(), &validation); err != nil || validation.Error !=
		"label: Too small: expected string to have >=1 characters, recipientName: Invalid input: expected string, received null, city: Invalid input: expected string, received boolean, countryIso: Too big: expected string to have exactly 2 characters, countryIso: Invalid string: must match pattern /^[A-Za-z]{2}$/, isDefaultShipping: Invalid input: expected boolean, received string" {
		t.Fatal("address validation did not match the TypeScript schema")
	}
	first := call("POST", path, owner, create("go-home", true, true))
	must(first, 201, "")
	home := decode(first)
	if home.UserID != ownerID || home.CountryISO != "US" || home.Line2 != nil || home.Phone != nil || !home.IsDefaultShipping || !home.IsDefaultBilling || home.CreatedAt == "" || home.UpdatedAt != home.CreatedAt {
		t.Fatal("address creation did not normalize and scope its public fields")
	}
	response := call("POST", path, owner, create("go-work", true, false))
	must(response, 201, "")
	work := decode(response)
	if work.IsDefaultBilling || !work.IsDefaultShipping {
		t.Fatal("new shipping address unexpectedly changed billing")
	}
	rows := list(owner)
	if len(rows) != 2 || rows[0].ID != work.ID || rows[1].ID != home.ID || rows[1].IsDefaultShipping || !rows[1].IsDefaultBilling {
		t.Fatal("default replacement and list ordering did not match the contract")
	}
	if len(list(other)) != 0 {
		t.Fatal("other owner received private addresses")
	}
	for _, fixture := range []struct{ method, suffix, body string }{
		{"GET", "", ""}, {"PATCH", "", `{"label":"go-other"}`}, {"DELETE", "", ""}, {"POST", "/default", `{"kind":"shipping"}`},
	} {
		must(call(fixture.method, path+"/"+work.ID+fixture.suffix, other, fixture.body), 404, "address.error.notFound")
	}
	must(call("POST", path+"/"+work.ID+"/default", owner, `{"kind":"both"}`), 400, "address.error.validationFailed")
	must(call("POST", path+"/"+work.ID+"/default", owner, `{"kind":"billing"}`), 204, "")
	response = call("PATCH", path+"/"+work.ID, owner, `{"countryIso":"gb","label":"go-expanded","userId":"go-other"}`)
	must(response, 200, "")
	work = decode(response)
	if work.UserID != ownerID || work.CountryISO != "GB" || !work.IsDefaultBilling || !work.IsDefaultShipping || work.Label == nil || *work.Label != "go-expanded" {
		t.Fatal("address patch lost ownership, defaults, or normalized fields")
	}
	unicodeName := "go-" + strings.Repeat("🔒", 252)
	unicodePatch, err := json.Marshal(object{"recipientName": unicodeName})
	if err != nil {
		t.Fatal(err)
	}
	response = call("PATCH", path+"/"+work.ID, owner, string(unicodePatch))
	must(response, 200, "")
	if decode(response).RecipientName != unicodeName {
		t.Fatal("address did not persist a Unicode name at the schema length limit")
	}
	service := address.New(store.(database.TransactionalDataStore), nil)
	if count, err := service.Count(t.Context(), ownerID); err != nil || count != 2 {
		t.Fatalf("address service count did not match the owner: %v", err)
	}
	if selected, err := service.Default(t.Context(), ownerID, address.Billing); err != nil || selected.ID != work.ID {
		t.Fatalf("address service did not return the current billing default: %v", err)
	}
	if updated, err := service.Update(t.Context(), ownerID, work.ID, address.Input{Clear: address.NullFields{Label: true}}); err != nil || updated.Label != nil || updated.RecipientName != unicodeName {
		t.Fatalf("address service did not clear just the supplied nullable field: %v", err)
	}
	if response := call("GET", path+"/"+work.ID, owner, ""); decode(response).Label != nil {
		t.Fatal("cleared address field persisted after reading the row again")
	}
	must(call("POST", path, owner, create("go-fail", true, true)), 500, "address.error.createFailed")
	response = call("GET", path+"/"+work.ID, owner, "")
	must(response, 200, "")
	if current := decode(response); !current.IsDefaultBilling || !current.IsDefaultShipping {
		t.Fatal("failed address creation did not roll back clearing the prior defaults")
	}
	var wg sync.WaitGroup
	for worker := range 8 {
		wg.Go(func() {
			response := call("POST", path, owner, create(fmt.Sprintf("go-concurrent-%d", worker), true, true))
			if response.Code != 201 {
				t.Errorf("concurrent address write returned HTTP %d", response.Code)
			}
		})
	}
	wg.Wait()
	shipping, billing := 0, 0
	rows = list(owner)
	for _, item := range rows {
		if item.IsDefaultShipping {
			shipping++
		}
		if item.IsDefaultBilling {
			billing++
		}
	}
	if len(rows) != 10 || shipping != 1 || billing != 1 {
		t.Fatalf("default invariant violated by concurrent updates: %d rows, %d shipping defaults, %d billing defaults", len(rows), shipping, billing)
	}
	must(call("DELETE", path+"/"+home.ID, owner, ""), 204, "")
	must(call("GET", path+"/"+home.ID, owner, ""), 404, "address.error.notFound")
}
