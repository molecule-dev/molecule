package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	flagdb "github.com/molecule-dev/molecule/go/bonds/featureflags/database"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/featureflags"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/featureflag"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteFeatureFlagHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-feature-resource.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	featureFlagHTTP(t, pool)
}

func TestPostgreSQLFeatureFlagHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	featureFlagHTTP(t, pool)
}

func featureFlagHTTP(t *testing.T, pool database.Pool) {
	t.Helper()
	t.Cleanup(func() { _ = pool.Close() })
	provider, err := flagdb.Open(t.Context(), pool, flagdb.Config{})
	if err != nil {
		t.Fatal(err)
	}
	runtime, err := New(t.Context(), Config{Database: pool, JWTSecret: strings.Repeat("a", 40), FeatureFlags: provider,
		Resources: []Resource{ResourceUser, ResourceFeatureFlag}})
	if err != nil {
		t.Fatal(err)
	}
	service := featureflag.New(pool.(database.Stores).DataStore(), nil)
	if !errors.Is(service.Delete(t.Context(), "unused", ""), featureflag.ErrFlagNotFound) {
		t.Fatal("blank flag ID was accepted for deletion")
	}
	active, err := bond.Require[featureflags.Provider](runtime.Registry(), featureflags.Category)
	if err != nil || active != provider {
		t.Fatal("configured provider is missing from the application-scoped registry")
	}
	const base = "/api/flags"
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
			t.Fatalf("%s %s returned %d, want %d", method, path, response.Code, status)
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
	read := func(response *httptest.ResponseRecorder) object {
		t.Helper()
		var result object
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
			t.Fatal("expected a JSON object")
		}
		return result
	}
	assertError := func(response *httptest.ResponseRecorder, text string) {
		t.Helper()
		data := read(response)
		if len(data) != 1 || data["error"] != text {
			t.Fatalf("unexpected error envelope for %q", text)
		}
	}
	owner, ownerID := signup("go-flags-owner")
	outsider, _ := signup("go-flags-outsider")
	assertError(call(401, "GET", base, "", ""), "Unauthorized.")
	validation := read(call(400, "POST", base, "", `{"key":"invalid key","name":null}`))
	if list, ok := validation["errors"].([]any); !ok || len(list) != 2 || validation["error"] != "Validation failed" {
		t.Fatal("flag validation did not send the expected error envelope")
	}
	assertFeatureFlagTypeScriptValidation(t, base, owner, call)
	call(400, "GET", base+"?limit=201&state=retired", owner, "")
	flag := read(call(201, "POST", base, owner, `{"key":"go-checkout","name":"Go checkout","default_value":null,"user_id":"ignored","state":"on"}`))
	flagID, _ := flag["id"].(string)
	if !isID(flagID) || flag["user_id"] != ownerID || flag["project_id"] != nil || flag["default_value"] != false ||
		flag["is_enabled"] != false || flag["state"] != "off" || flag["created_at"] == "" || flag["created_at"] != flag["updated_at"] ||
		flag["stale_days"] != float64(30) || flag["environment"] != "production" || flag["flag_type"] != "boolean" {
		t.Fatal("flag create produced unexpected defaults or ownership")
	}
	path := base + "/" + flagID
	assertError(call(404, "GET", path, outsider, ""), "Flag not found")
	assertError(call(404, "PUT", path, outsider, `{"name":"Go outsider"}`), "Flag not found")
	assertError(call(404, "DELETE", path, outsider, ""), "Flag not found")
	assertError(call(404, "POST", path+"/rules", outsider, `{"attribute":"plan","operator":"eq"}`), "Flag not found")
	updated := read(call(200, "PUT", path, owner, `{"state":"on","is_enabled":true,"default_value":{"treatment":"false"},"rollout_percentage":45,"key":"ignored"}`))
	config, _ := updated["default_value"].(map[string]any)
	if updated["state"] != "on" || updated["key"] != "go-checkout" || updated["rollout_percentage"] != float64(45) || config["treatment"] != "false" {
		t.Fatal("flag patch did not preserve immutable fields or native JSON values")
	}
	call(200, "PUT", path, owner, `{"default_value":null}`)
	if got := read(call(200, "GET", path, owner, "")); got["default_value"] != nil {
		t.Fatal("patch could not clear the default value")
	}
	page := read(call(200, "GET", base+"?state=on&page=1&limit=1", owner, ""))
	pageData, _ := page["data"].([]any)
	if page["limit"] != float64(1) || page["page"] != float64(1) || page["total"] != float64(1) || len(pageData) != 1 {
		t.Fatal("filtered list returned invalid data and metadata")
	}
	page = read(call(200, "GET", base+"/", outsider, ""))
	if data, _ := page["data"].([]any); len(data) != 0 || data == nil || page["total"] != float64(0) {
		t.Fatal("outsider received a flag in the private list")
	}
	prior := read(call(201, "POST", path+"/rules", owner, `{"attribute":"role","operator":"in","value":["tester","admin"],"serve_value":false,"priority":3}`))
	rule := read(call(201, "POST", path+"/rules", owner, `{"attribute":"plan","operator":"eq","value":"false","serve_value":7}`))
	ruleID, _ := rule["id"].(string)
	if !isID(ruleID) || rule["flag_id"] != flagID || rule["priority"] != float64(100) || rule["value"] != "false" || rule["serve_value"] != float64(7) {
		t.Fatal("targeting rule did not preserve the request's JSON types")
	}
	var rules []object
	if err := json.Unmarshal(call(200, "GET", path+"/rules", owner, "").Body.Bytes(), &rules); err != nil ||
		len(rules) != 2 || rules[0]["id"] != prior["id"] || rules[1]["id"] != ruleID {
		t.Fatal("targeting rules were not returned in priority order")
	}
	assertError(call(404, "DELETE", path+"/rules/"+ruleID, outsider, ""), "Rule not found")
	call(204, "DELETE", path+"/rules/"+ruleID, owner, "")
	assertError(call(404, "DELETE", path+"/rules/"+ruleID, owner, ""), "Rule not found")
	if _, err := provider.SetFlag(t.Context(), featureflags.Definition{Name: "go-checkout", Enabled: true}); err != nil {
		t.Fatal("provider and resource schemas collided")
	}
	call(204, "DELETE", path, owner, "")
	assertError(call(404, "GET", path+"/rules", owner, ""), "Flag not found")
	count, err := pool.(database.Stores).DataStore().Count(t.Context(), "feature_flag_targeting_rules", nil)
	if err != nil || count != 0 {
		t.Fatal("flag deletion left targeting rules")
	}
	if enabled, err := provider.IsEnabled(t.Context(), "go-checkout", nil); !enabled || err != nil {
		t.Fatal("deleting an HTTP flag changed the provider's separate definition")
	}
}

func assertFeatureFlagTypeScriptValidation(t *testing.T, base, owner string, call func(int, string, string, string, string) *httptest.ResponseRecorder) {
	t.Helper()
	fixtures := []struct {
		method, suffix, input string
		issues                []validation.Issue
	}{
		{"POST", "", `{}`, []validation.Issue{
			{Field: "key", Code: "invalid_type", Message: "Invalid input: expected string, received undefined"},
			{Field: "name", Code: "invalid_type", Message: "Invalid input: expected string, received undefined"},
		}},
		{"POST", "", `{"project_id":"go-bad","key":"","name":null,"flag_type":5,"rollout_percentage":2.5,"is_enabled":"false","environment":""}`, []validation.Issue{
			{Field: "project_id", Code: "invalid_format", Message: "Invalid UUID"},
			{Field: "key", Code: "too_small", Message: "Too small: expected string to have >=1 characters"},
			{Field: "key", Code: "invalid_format", Message: `Invalid string: must match pattern /^[a-zA-Z0-9_.-]+$/`},
			{Field: "name", Code: "invalid_type", Message: "Invalid input: expected string, received null"},
			{Field: "flag_type", Code: "invalid_value", Message: `Invalid option: expected one of "boolean"|"multivariate"|"string"|"number"`},
			{Field: "rollout_percentage", Code: "invalid_type", Message: "Invalid input: expected int, received number"},
			{Field: "is_enabled", Code: "invalid_type", Message: "Invalid input: expected boolean, received string"},
			{Field: "environment", Code: "too_small", Message: "Too small: expected string to have >=1 characters"},
		}},
		{"GET", "?page=&limit=201&project_id=a&project_id=b&environment=go-dev&environment=go-prod&state=on&state=off", "", []validation.Issue{
			{Field: "page", Code: "too_small", Message: "Too small: expected number to be >=1"},
			{Field: "limit", Code: "too_big", Message: "Too big: expected number to be <=200"},
			{Field: "project_id", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
			{Field: "environment", Code: "invalid_type", Message: "Invalid input: expected string, received array"},
			{Field: "state", Code: "invalid_value", Message: `Invalid option: expected one of "on"|"off"|"killed"|"scheduled"`},
		}},
	}
	for _, fixture := range fixtures {
		var response struct {
			Error  string
			Errors []validation.Issue
		}
		out := call(400, fixture.method, base+fixture.suffix, owner, fixture.input)
		if err := json.Unmarshal(out.Body.Bytes(), &response); err != nil || response.Error != "Validation failed" || !reflect.DeepEqual(response.Errors, fixture.issues) {
			t.Fatalf("feature flag test did not match the TypeScript validation response: %s", out.Body)
		}
	}
	var paging struct{ Page, Limit int }
	if err := json.Unmarshal(call(200, "GET", base+"?page=0x10&limit=1e2", owner, "").Body.Bytes(), &paging); err != nil ||
		paging.Page != 16 || paging.Limit != 100 {
		t.Fatal("valid TypeScript query coercion was rejected or changed")
	}
}
