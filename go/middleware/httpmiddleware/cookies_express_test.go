package httpmiddleware_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func TestExpressCookieFirstValueCompatibility(t *testing.T) {
	const secret = "go-cookie-compatibility-test-key-01"
	options := httpmiddleware.CookieOptions{Secrets: []string{secret}}
	parser, err := httpmiddleware.NewExpressCookieParser(options)
	if err != nil {
		t.Fatal(err)
	}
	value, err := httpmiddleware.SignCookie("go-later", secret)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "/go-cookies", nil)
	request.Header.Add("Cookie", `go-choice="go%20first"; go-signed=s%3Ainvalid.signature; =go-empty-name; go-null=j%3Anull`)
	request.Header.Add("Cookie", "go-choice=go-second; go-signed="+url.PathEscape(value))
	response := httptest.NewRecorder()
	parser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		values := httpmiddleware.IncomingCookies(r)
		if values.Unsigned["go-choice"] != "go first" || values.Unsigned[""] != "go-empty-name" || values.Unsigned["go-null"] != "j:null" || values.Signed["go-signed"] != false || values.Rejected["go-choice"] {
			t.Fatal("the parser did not preserve Express's first value and signed cookie behavior")
		}
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(response, request)
	data, err := json.Marshal(options)
	if response.Code != http.StatusNoContent || err != nil || strings.Contains(string(data), secret) || strings.Contains(fmt.Sprintf("%v %#v", options, options), secret) {
		t.Fatal("Express cookie options exposed the signing value or the parser did not continue")
	}
}

func TestExpressCookieWireRotationAndFallbacks(t *testing.T) {
	current, previous := strings.Repeat("go-current-", 4), strings.Repeat("go-previous-", 4)
	previousSignature, err := httpmiddleware.SignCookie(`j:{"state":"go-value"}`, previous)
	if err != nil {
		t.Fatal(err)
	}
	var decodeCalls int
	parser, err := httpmiddleware.NewCookieParser(httpmiddleware.CookieOptions{Secrets: []string{current, previous}, Decode: func(value string) (string, error) {
		decodeCalls++
		if value == "go-malformed" {
			return "", errors.New("go-private decoder incident")
		}
		return url.PathUnescape(value)
	}})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "/go-cookies", nil)
	request.Header.Add("Cookie", `go-quoted="go%20quoted"; go-malformed=go-malformed; go-unicode=%FF; go-false=j%3Afalse; go-null=j%3Anull`)
	request.Header.Add("Cookie", "go-old="+url.PathEscape(previousSignature)+"; go-bad=s%3Ago.bad; go-dupe=go-a; go-dupe=go-b")
	response := httptest.NewRecorder()
	inspect := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookies := httpmiddleware.IncomingCookies(r)
		if cookies.Unsigned["go-quoted"] != "go quoted" || cookies.Unsigned["go-malformed"] != "go-malformed" || cookies.Unsigned["go-unicode"] != "%FF" ||
			cookies.Unsigned["go-false"] != "j:false" || cookies.Unsigned["go-null"] != "j:null" {
			t.Fatal("Express cookie scalar, quoting, or decoder fallbacks changed on the wire")
		}
		signed, _ := cookies.Signed["go-old"].(map[string]any)
		if signed["state"] != "go-value" || cookies.Signed["go-bad"] != false || !cookies.Rejected["go-bad"] ||
			cookies.Unsigned["go-dupe"] != nil || !cookies.Rejected["go-dupe"] {
			t.Fatal("the parser lost rotated signing, invalid signature or ambiguous cookie handling")
		}
		actual, err := httpmiddleware.SignExpressCookie(r, "go-issued")
		expected, _ := httpmiddleware.SignCookie("go-issued", current)
		if err != nil || actual != expected {
			t.Fatal("outgoing Express cookie did not use the active signing key")
		}
		w.WriteHeader(http.StatusNoContent)
	})
	parser(parser(inspect)).ServeHTTP(response, request)
	if response.Code != http.StatusNoContent || decodeCalls != 8 {
		t.Fatalf("the Express cookie middleware parsed a resolved request twice or stopped unexpectedly: %d, %d", response.Code, decodeCalls)
	}
	if _, err := httpmiddleware.NewCookieParser(httpmiddleware.CookieOptions{Secrets: []string{}}); err == nil {
		t.Fatal("an explicitly empty Express cookie secret list was accepted")
	}
	if _, err := httpmiddleware.SignExpressCookie(request, "go-unsigned"); err == nil {
		t.Fatal("an outgoing cookie could be signed without a configured key")
	}
}
