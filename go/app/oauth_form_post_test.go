package app

import (
	"context"
	"html/template"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

const fixtureFormPostOrigin = "https://app.example.test"

type formPostProvider struct {
	allowedCode   string
	authorization *url.URL
	appOrigin     string
	exchanges     atomic.Int32
}

func (*formPostProvider) UsesFormPost() bool { return true }

func (p *formPostProvider) Authorize(details oauth.Authorization) (*url.URL, error) {
	destination := url.URL{Scheme: "https", Host: "provider.example.test", Path: "/go-authorize"}
	if p.authorization != nil {
		destination = *p.authorization
	}
	destination.RawQuery = url.Values{
		"response_mode": {"form_post"}, "state": {details.State}, "redirect_uri": {details.RedirectURI},
	}.Encode()
	return &destination, nil
}

func (p *formPostProvider) Verify(_ context.Context, exchange oauth.Exchange) (oauth.User, error) {
	p.exchanges.Add(1)
	if exchange.Code != p.allowedCode || len(exchange.Verifier) != 43 || exchange.RedirectURI != p.appOrigin+oauthFormPostPath("go-form") {
		return oauth.User{}, oauth.ErrRejected
	}
	return oauth.User{Subject: "go-form-post-subject", Username: "go-form-post-user", Email: "go-form-post@example.test", EmailVerified: true}, nil
}

func TestOAuthFormPostContinuation(t *testing.T) {
	for _, fixture := range []struct {
		name string
		open func(*testing.T) (database.Pool, error)
	}{
		{"SQLite", func(t *testing.T) (database.Pool, error) {
			return sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-oauth-form.sqlite"))
		}},
		{"PostgreSQL", func(t *testing.T) (database.Pool, error) {
			return postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
		}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			pool, err := fixture.open(t)
			if err != nil {
				t.Fatal("could not initialize the isolated OAuth form database")
			}
			verifyFormPostContinuation(t, pool)
		})
	}
}

func verifyFormPostContinuation(t *testing.T, pool database.Pool) {
	t.Helper()
	const redirect = "/settings?tab=go-account"
	const provider = "go-form"
	callback := oauthFormPostPath(provider)
	// The fixture code contains markup characters to exercise HTML escaping.
	formProvider := &formPostProvider{appOrigin: fixtureFormPostOrigin, allowedCode: `go-form-code"><script>go-code</script>`}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, SecureCookies: true,
		OAuthOrigin: fixtureFormPostOrigin, OAuthProviders: map[string]oauth.Provider{provider: formProvider}})
	t.Cleanup(func() { _ = f.runtime.Close() })
	start := f.call(302, http.MethodGet, "/api/users/oauth/"+provider+"?redirect_to="+url.QueryEscape(redirect), "", "")
	target, err := url.Parse(start.Header().Get("Location"))
	if err != nil || target.Query().Get("redirect_uri") != fixtureFormPostOrigin+callback || target.Query().Get("response_mode") != "form_post" {
		t.Fatal("form-post provider did not receive the canonical API callback URL")
	}
	state := target.Query().Get("state")
	if len(state) != 64 {
		t.Fatal("form-post start omitted its browser-bound state")
	}
	flowCookies := start.Result().Cookies()
	for _, cookie := range flowCookies {
		if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteLaxMode {
			t.Fatal("form-post authorization rewrote the browser's first-party cookie policy")
		}
	}
	post := func(state string, continuation bool, cookies []*http.Cookie) *httptest.ResponseRecorder {
		t.Helper()
		fields := url.Values{"code": {formProvider.allowedCode}, "state": {state}}
		if continuation {
			fields.Set("continue", "1")
		}
		request := httptest.NewRequest(http.MethodPost, fixtureFormPostOrigin+callback, strings.NewReader(fields.Encode()))
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		for _, cookie := range cookies {
			request.AddCookie(cookie)
		}
		response := httptest.NewRecorder()
		f.runtime.ServeHTTP(response, request)
		return response
	}
	first := post(state, false, nil)
	if first.Code != http.StatusOK || first.Header().Get("Cache-Control") != "no-store" || first.Header().Get("Referrer-Policy") != "no-referrer" ||
		!strings.Contains(first.Header().Get("Content-Security-Policy"), "form-action 'self'") || !strings.Contains(first.Body.String(), `action="`+callback+`"`) ||
		strings.Contains(first.Body.String(), formProvider.allowedCode) || !strings.Contains(first.Body.String(), "&lt;script&gt;go-code") || formProvider.exchanges.Load() != 0 {
		t.Fatal("the cross-site POST did not get an isolated first-party continuation")
	}
	if post(state, true, nil).Code != 403 || post(strings.Repeat("0", 64), true, flowCookies).Code != 403 || formProvider.exchanges.Load() != 0 {
		t.Fatal("the callback exchanged a code without the initiating browser and matching state")
	}
	completed := post(state, true, flowCookies)
	if completed.Code != http.StatusSeeOther || completed.Header().Get("Location") != fixtureFormPostOrigin+redirect ||
		completed.Header().Get("Authorization") != "" || strings.Contains(completed.Body.String(), formProvider.allowedCode) || formProvider.exchanges.Load() != 1 {
		t.Fatal("the callback failed to exchange the code once and redirect without credentials")
	}
	request := httptest.NewRequest(http.MethodGet, fixtureFormPostOrigin+"/api/users/me", nil)
	for _, cookie := range completed.Result().Cookies() {
		if cookie.MaxAge > 0 {
			request.AddCookie(cookie)
		}
	}
	me := httptest.NewRecorder()
	f.runtime.ServeHTTP(me, request)
	if me.Code != 200 || !strings.Contains(me.Body.String(), "go-form-post@example.test") || post(state, true, flowCookies).Code != 403 || formProvider.exchanges.Load() != 1 {
		t.Fatal("the callback did not establish a browser session or accepted a replay")
	}
}

func TestOAuthFormPostChromium(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_OAUTH_FORM_NODE_DIR")
	executable := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if fixture == "" || executable == "" {
		t.Skip("requires the pinned Playwright Chromium fixture")
	}
	if !filepath.IsAbs(fixture) || !filepath.IsAbs(executable) {
		t.Fatal("provide absolute paths for Playwright and Chromium")
	}
	const callback = "/api/users/oauth/go-form/callback"
	const authorizeCode = "go-chromium-form-code"
	var application *Application
	var crossSite, firstParty atomic.Int32
	appHTTP := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(`<a href="/api/users/oauth/go-form?redirect_to=%2Fapi%2Fusers%2Fme">Sign in</a>`))
			return
		}
		if r.URL.Path == callback {
			_, cookieErr := r.Cookie("oauth_state")
			switch site := r.Header.Get("Sec-Fetch-Site"); {
			case site == "cross-site" && cookieErr == http.ErrNoCookie:
				crossSite.Add(1)
			case site == "same-origin" && cookieErr == nil:
				firstParty.Add(1)
			}
		}
		application.ServeHTTP(w, r)
	}))
	t.Cleanup(appHTTP.Close)
	origin := "http://" + appHTTP.Listener.Addr().String()
	page := template.Must(template.New("vendor-form").Parse(`<form method="post" action="{{.Action}}">
<input type="hidden" name="state" value="{{.State}}"><input type="hidden" name="code" value="{{.Code}}">
<button type="submit">Return to the app</button></form>`))
	vendor := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target := r.URL.Query().Get("redirect_uri")
		if target != origin+callback || r.URL.Query().Get("response_mode") != "form_post" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		_ = page.Execute(w, struct{ Action, State, Code string }{target, r.URL.Query().Get("state"), authorizeCode})
	}))
	t.Cleanup(vendor.Close)
	// Chromium treats localhost and 127.0.0.1 as different sites.
	authorization, err := url.Parse(strings.Replace(vendor.URL, "127.0.0.1", "localhost", 1) + "/go-authorize")
	if err != nil {
		t.Fatal("could not address the loopback OAuth provider")
	}
	provider := &formPostProvider{appOrigin: origin, authorization: authorization, allowedCode: authorizeCode}
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-chromium-oauth-form.sqlite"))
	if err != nil {
		t.Fatal("could not initialize the Chromium OAuth database")
	}
	application = newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, OAuthOrigin: origin,
		OAuthProviders: map[string]oauth.Provider{"go-form": provider}}).runtime
	t.Cleanup(func() { _ = application.Close() })
	appHTTP.Start()
	const browserProgram = `
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
const [origin, executablePath] = process.argv.slice(1);
const browser = await chromium.launch({headless:true, executablePath});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', () => errors.push('pageerror'));
  page.on('response', response => { if (response.status() >= 500) errors.push('server error') });
  await page.goto(origin);
  await page.getByRole('link', {name:'Sign in'}).click();
  await page.getByRole('button', {name:'Return to the app'}).click();
  await page.waitForURL(origin+'/api/users/me');
  assert.match(await page.locator('body').innerText(), /go-form-post@example\.test/);
  await page.reload();
  assert.match(await page.locator('body').innerText(), /go-form-post@example\.test/);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	browser := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", browserProgram, origin, executable)
	browser.Dir = fixture
	browser.Env = []string{"PATH=" + os.Getenv("PATH")}
	if err := browser.Run(); err != nil {
		t.Fatalf("Chromium could not finish the OAuth form sign-in: %v (cross-site %d, first-party %d, exchanges %d)",
			err, crossSite.Load(), firstParty.Load(), provider.exchanges.Load())
	}
	if crossSite.Load() != 1 || firstParty.Load() != 1 || provider.exchanges.Load() != 1 {
		t.Fatal("Chromium did not carry the browser state exclusively on the first-party continuation")
	}
}
