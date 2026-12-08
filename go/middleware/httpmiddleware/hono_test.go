package httpmiddleware_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func TestHonoBodyParserFormJSONAndPassThrough(t *testing.T) {
	observe := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parser := httpmiddleware.ParsedBody(r)
		replayed, _ := io.ReadAll(r.Body)
		httpmiddleware.WriteJSON(w, http.StatusOK, map[string]any{
			"parsed": parser.Value, "raw": string(parser.Raw), "replayed": string(replayed),
		})
	})
	request := func(handler http.Handler, contentType, body string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		r.Header.Set("Content-Type", contentType)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		return response
	}
	handler := httpmiddleware.HonoBodyParser(observe)
	form := request(handler, "application/x-www-form-urlencoded", "x=false&x=7&query=go+hello%ZZ&semi=a;b")
	if form.Code != http.StatusOK || !strings.Contains(form.Body.String(), `"parsed":{"query":"go hello%ZZ","semi":"a;b","x":7}`) {
		t.Fatalf("form parsing = %d %s", form.Code, form.Body)
	}
	parsed := request(handler, "Application/JSON; charset=utf-8", `{"value":"go-élan"}`)
	if parsed.Code != http.StatusOK || !strings.Contains(parsed.Body.String(), `"parsed":{"value":"go-élan"}`) || !strings.Contains(parsed.Body.String(), `"raw":"{\"value\":\"go-élan\"}"`) {
		t.Fatalf("raw JSON capture = %d %s", parsed.Code, parsed.Body)
	}
	unparsed := request(handler, "multipart/form-data; boundary=go-test", "go-upload-passthrough")
	if unparsed.Code != http.StatusOK || !strings.Contains(unparsed.Body.String(), `"parsed":{},"raw":"","replayed":"go-upload-passthrough"`) {
		t.Fatalf("upload passthrough = %d %s", unparsed.Code, unparsed.Body)
	}
	bad := request(handler, "application/json", `{"go-fragment":`)
	if bad.Code != http.StatusInternalServerError || bad.Body.String() != `{"error":"Internal Server Error"}` {
		t.Fatalf("terminal JSON response = %d %s", bad.Code, bad.Body)
	}
	large := request(handler, "application/x-www-form-urlencoded", strings.Repeat("p=0&", 101))
	if large.Code != http.StatusRequestEntityTooLarge || !strings.Contains(large.Body.String(), "middleware.error.payloadTooLarge") {
		t.Fatalf("form parameter limit = %d %s", large.Code, large.Body)
	}
	strict := false
	factory, err := httpmiddleware.NewHonoJSONBodyParser(httpmiddleware.HonoJSONBodyOptions{Limit: "0.01kb", Strict: &strict, Types: []string{"application/*+json"}})
	if err != nil {
		t.Fatal(err)
	}
	scalar := request(factory(observe), "application/vendor+json", "false")
	if scalar.Code != http.StatusOK || scalar.Body.String() != `{"parsed":false,"raw":"","replayed":"false"}` {
		t.Fatalf("route parser = %d %s", scalar.Code, scalar.Body)
	}
	largeJSON := request(factory(observe), "application/vendor+json", `{"shorten":7}`)
	if largeJSON.Code != http.StatusInternalServerError {
		t.Fatalf("route parser limit = %d %s", largeJSON.Code, largeJSON.Body)
	}
	if _, err := httpmiddleware.NewHonoJSONBodyParser(httpmiddleware.HonoJSONBodyOptions{Limit: "unknown"}); err == nil {
		t.Fatal("invalid body limit accepted")
	}
}

func TestHonoCookiesMatchNodeWire(t *testing.T) {
	const active = "go fixture signing key"
	const previous = "previous go fixture signing key"
	const value = `j:{"name":"go-élan"}`
	key, err := httpmiddleware.ImportHonoCookieKey(active)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, time.December, 7, 19, 22, 33, 0, time.UTC)
	maxAge := 1999 * time.Millisecond
	options := httpmiddleware.HonoCookieOptions{
		Signed: true, MaxAge: &maxAge, Domain: ".example.test", HTTPOnly: true, Secure: true,
		Partitioned: true, Priority: "high", SameSite: http.SameSiteNoneMode,
	}
	encoded, err := httpmiddleware.SerializeHonoCookie("go-session", value, options, key, now)
	// Reference produced with cookie 2.0.2 and the same HMAC SHA-256 fixture.
	const expected = "go-session=s%3Aj%3A%7B%22name%22%3A%22go-%C3%A9lan%22%7D.%2BSRdTlDcRXcGY%2FCgjGr%2BAniEcn4yvfRtUDog5iaj%2FKU; Max-Age=1; Domain=.example.test; Path=/; Expires=Mon, 07 Dec 2026 19:22:34 GMT; HttpOnly; Secure; Partitioned; Priority=High; SameSite=None"
	if err != nil || encoded != expected {
		t.Fatalf("serialized Set-Cookie differs from reference, %v", err)
	}
	parser, err := httpmiddleware.NewHonoCookieParser(httpmiddleware.CookieOptions{Secrets: []string{active, previous}})
	if err != nil {
		t.Fatal(err)
	}
	oldKey, _ := httpmiddleware.ImportHonoCookieKey(previous)
	old, _ := httpmiddleware.SerializeHonoCookie("go-old", "go-old-value", httpmiddleware.HonoCookieOptions{Signed: true}, oldKey, now)
	first, _, _ := strings.Cut(encoded, ";")
	older, _, _ := strings.Cut(old, ";")
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Cookie", first+"; "+older+"; go-tampered=s%3Afake.invalid; go-first=one; go-first=two; go-false=j%3Afalse")
	response := httptest.NewRecorder()
	parser(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		got := httpmiddleware.IncomingCookies(req)
		session, _ := got.Signed["go-session"].(map[string]any)
		if session["name"] != "go-élan" || got.Signed["go-old"] != "go-old-value" || got.Signed["go-tampered"] != false ||
			!got.Rejected["go-tampered"] || got.Unsigned["go-first"] != "one" || got.Unsigned["go-false"] != "j:false" {
			t.Error("incoming cookie values differ from the Hono parser contract")
		}
		if err := httpmiddleware.SetHonoCookie(w, req, "go-issued", "fresh", httpmiddleware.HonoCookieOptions{Signed: true}); err != nil {
			t.Fatal(err)
		}
	})).ServeHTTP(response, r)
	if !strings.HasPrefix(response.Header().Get("Set-Cookie"), "go-issued=s%3Afresh.") {
		t.Fatal("serializer did not use the current parser's signing key")
	}
	if _, err := httpmiddleware.NewHonoCookieParser(httpmiddleware.CookieOptions{Secrets: []string{}}); err == nil {
		t.Fatal("explicitly empty secrets accepted")
	}
	if _, err := httpmiddleware.SerializeHonoCookie("go-test", "value", httpmiddleware.HonoCookieOptions{Signed: true}, httpmiddleware.HonoCookieKey{}, now); err == nil {
		t.Fatal("signed cookie serialized without a configured key")
	}
}

func TestHonoCORSHeadersAndDefaultAllowlist(t *testing.T) {
	options := httpmiddleware.HonoCORSDefaults(map[string]string{
		"NODE_ENV": "test", "APP_URL": "https://app.example.test:443/profile", "APP_URL_SCHEME": "go-app",
	})
	options.MaxAge = 600
	factory, err := httpmiddleware.NewHonoCORS(options)
	if err != nil {
		t.Fatal(err)
	}
	handler := factory(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	}))
	run := func(method, origin string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, "https://api.example.test", nil)
		r.Header.Set("Origin", origin)
		r.Header.Set("Access-Control-Request-Method", "PATCH")
		r.Header.Set("Access-Control-Request-Headers", "Authorization, X-Go-Client")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	for _, origin := range []string{"https://app.example.test", "http://127.0.0.1:3000", "capacitor://localhost", "go-app://-"} {
		response := run(http.MethodOptions, origin)
		header := response.Header()
		if response.Code != http.StatusNoContent || header.Get("Access-Control-Allow-Origin") != origin ||
			header.Get("Access-Control-Allow-Credentials") != "true" || header.Get("Access-Control-Allow-Methods") != "GET,HEAD,PUT,PATCH,POST,DELETE" ||
			header.Get("Access-Control-Allow-Headers") != "Authorization, X-Go-Client" || header.Get("Access-Control-Max-Age") != "600" ||
			header.Get("Access-Control-Expose-Headers") != "authorization, set-authorization" || header.Get("Vary") != "Origin, Access-Control-Request-Headers" {
			t.Fatalf("preflight for %s = %d %v", origin, response.Code, header)
		}
	}
	if response := run(http.MethodOptions, "https://other.example.test"); response.Code != http.StatusNoContent || response.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("unexpected cross-origin grant: %d, %v", response.Code, response.Header())
	}
	if response := run(http.MethodGet, "https://app.example.test"); response.Code != http.StatusAccepted || response.Header().Get("Vary") != "Origin" {
		t.Fatalf("normal CORS response = %d %v", response.Code, response.Header())
	}
	if _, err := httpmiddleware.NewHonoCORS(httpmiddleware.CORSOptions{Credentials: true, AllowAnyOrigin: true}); err == nil {
		t.Fatal("credentialed wildcard accepted")
	}
}

func TestHonoCookieValuesAreJSONSerializable(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Cookie", "go-data=j%3A%7B%22active%22%3Atrue%7D")
	response := httptest.NewRecorder()
	httpmiddleware.HonoCookieParser(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_ = json.NewEncoder(w).Encode(httpmiddleware.IncomingCookies(req).Unsigned)
	})).ServeHTTP(response, r)
	if response.Body.String() != "{\"go-data\":{\"active\":true}}\n" {
		t.Fatalf("parsed JSON cookie = %s", response.Body)
	}
}
