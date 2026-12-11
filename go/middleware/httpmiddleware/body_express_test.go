package httpmiddleware_test

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/andybalholm/brotli"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"golang.org/x/text/encoding/unicode"
)

func TestExpressBodyParserMediaHelpersAndRequestMatcher(t *testing.T) {
	if !httpmiddleware.IsURLEncoded("APPLICATION/X-WWW-FORM-URLENCODED ; charset=UTF-8") || httpmiddleware.IsURLEncoded("application/x-www-form-urlencoded-extra") ||
		!httpmiddleware.IsMultipartBody("Multipart/Mixed; boundary=go-boundary") || httpmiddleware.IsMultipartBody("go-multipart/form-data") {
		t.Fatal("Express body format detection changed")
	}
	if !httpmiddleware.AcceptsType([]string{" image/* "}, " IMAGE/PNG ; charset=utf-8") || httpmiddleware.AcceptsType([]string{"image/png"}, "image/jpeg") ||
		httpmiddleware.FormatByteLimit(1536) != "1.5 KB" || httpmiddleware.FormatByteLimit(512) != "512 B" {
		t.Fatal("Express upload media or byte limit formatting changed")
	}
	matcher := func(r *http.Request) bool { return r.Header.Get("X-Go-Test-Body") == "json" }
	if _, err := httpmiddleware.NewExpressJSONParser(httpmiddleware.ExpressJSONOptions{Types: []string{"application/json"}, Match: matcher}); err == nil {
		t.Fatal("ambiguous Express body matching options were accepted")
	}
	parser, err := httpmiddleware.NewExpressJSONParser(httpmiddleware.ExpressJSONOptions{Match: matcher, CaptureRaw: true})
	if err != nil {
		t.Fatal(err)
	}
	const payload = `{"fixture":"go-json"}`
	handler := parser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !matcher(r) {
			body, _ := io.ReadAll(r.Body)
			if string(body) != payload {
				t.Fatal("the matcher consumed a rejected request body")
			}
		} else {
			parsed := httpmiddleware.ParsedBody(r)
			object, _ := parsed.Value.(map[string]any)
			if object["fixture"] != "go-json" || string(parsed.Raw) != payload {
				t.Fatal("the custom matcher did not select the parsed response and raw body")
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	for _, selected := range []string{"json", "untouched"} {
		request := httptest.NewRequest(http.MethodPost, "/go-matcher", strings.NewReader(payload))
		request.Header.Set("Content-Type", "text/plain; charset=utf-8")
		request.Header.Set("X-Go-Test-Body", selected)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusNoContent {
			t.Fatal("the matcher prevented the HTTP handler from running")
		}
	}
}

func TestExpressJSONEncodingAndVerify(t *testing.T) {
	raw := []byte(`{"name":"go-élan"}`)
	compress := func(body []byte, create func(io.Writer) io.WriteCloser) []byte {
		t.Helper()
		var output bytes.Buffer
		writer := create(&output)
		if _, err := writer.Write(body); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		return output.Bytes()
	}
	observation := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := httpmiddleware.ParsedBody(r)
		_ = json.NewEncoder(w).Encode(map[string]any{"value": body.Value, "raw": body.Raw})
	})
	utf16, err := unicode.UTF16(unicode.LittleEndian, unicode.UseBOM).NewEncoder().Bytes(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		name, charset, encoding string
		wire, inflated          []byte
	}{
		{"gzip", "utf-8", "gzip", compress(raw, func(out io.Writer) io.WriteCloser { return gzip.NewWriter(out) }), raw},
		{"deflate", "utf-8", "deflate", compress(raw, func(out io.Writer) io.WriteCloser { return zlib.NewWriter(out) }), raw},
		{"brotli", "utf-8", "br", compress(raw, func(out io.Writer) io.WriteCloser { return brotli.NewWriter(out) }), raw},
		{"utf16", "utf-16le", "", utf16, utf16},
	} {
		t.Run(item.name, func(t *testing.T) {
			checks := 0
			parser, err := httpmiddleware.NewExpressJSONParser(httpmiddleware.ExpressJSONOptions{
				CaptureRaw: true, Types: []string{"application/*+json"},
				Verify: func(r *http.Request, input []byte, charset string) error {
					if r.URL.Path != "/go-encoded" || charset != item.charset || !bytes.Equal(input, item.inflated) {
						t.Fatal("Express verify did not receive the inflated raw body and declared charset")
					}
					checks++
					input[0] = 'x'
					return nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest(http.MethodPost, "/go-encoded", bytes.NewReader(item.wire))
			r.Header.Set("Content-Type", "application/go+json; charset="+item.charset)
			if item.encoding != "" {
				r.Header.Set("Content-Encoding", item.encoding)
			}
			w := httptest.NewRecorder()
			parser(observation).ServeHTTP(w, r)
			var result struct {
				Value map[string]string
				Raw   []byte
			}
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Value["name"] != "go-élan" || !bytes.Equal(result.Raw, item.inflated) || checks != 1 {
				t.Fatal("Express accepted bytes failed to round trip through JSON parsing and raw verification")
			}
		})
	}
	probe := func(options httpmiddleware.ExpressJSONOptions, data []byte, contentEncoding string) *httptest.ResponseRecorder {
		t.Helper()
		parser, err := httpmiddleware.NewExpressJSONParser(options)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(http.MethodPost, "/go-encoded", bytes.NewReader(data))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Content-Encoding", contentEncoding)
		w := httptest.NewRecorder()
		parser(observation).ServeHTTP(w, r)
		return w
	}
	compressed := compress([]byte(`{"value":"`+strings.Repeat("x", 200)+`"}`), func(out io.Writer) io.WriteCloser { return gzip.NewWriter(out) })
	if response := probe(httpmiddleware.ExpressJSONOptions{MaxBytes: 60}, compressed, "gzip"); response.Code != 500 || response.Body.String() != `{"error":"Internal Server Error"}` {
		t.Fatal("the Express JSON size limit did not apply to inflated input")
	}
	disabled := false
	if response := probe(httpmiddleware.ExpressJSONOptions{Inflate: &disabled}, compressed, "gzip"); response.Code != 500 {
		t.Fatal("Express JSON accepted a compressed body when inflation was disabled")
	}
	if response := probe(httpmiddleware.ExpressJSONOptions{Verify: func(*http.Request, []byte, string) error {
		return errors.New("go-internal verifier incident")
	}}, raw, ""); response.Code != 500 || strings.Contains(response.Body.String(), "go-internal verifier incident") {
		t.Fatal("the Express JSON verifier leaked its diagnostic or allowed the request")
	}
}

func TestExpressFormAndMultipartWireContract(t *testing.T) {
	inspect := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		httpmiddleware.WriteJSON(w, 200, map[string]any{"value": httpmiddleware.ParsedBody(r).Value, "wire": string(raw)})
	})
	handler := httpmiddleware.ExpressBodyParser(inspect)
	request := func(media, text string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/go-express", strings.NewReader(text))
		r.Header.Set("Content-Type", media)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	const formMedia = "application/x-www-form-urlencoded; charset=utf-8"
	if result := request(formMedia, "go-x=false&go-x=3&go-semicolon=a;b&go-space=a+b"); result.Code != 200 ||
		!strings.Contains(result.Body.String(), `"value":{"go-semicolon":"a;b","go-space":"a b","go-x":3}`) {
		t.Fatal("Express URL-encoded bodies did not preserve decoded JSON, duplicate fields and semicolons")
	}
	if result := request(formMedia, "go-invalid=%ZZ"); result.Code != 400 || !strings.Contains(result.Body.String(), "middleware.error.badRequest") {
		t.Fatal("a malformed Express form did not produce its translated request error")
	}
	if result := request("application/x-www-form-urlencoded; charset=iso-8859-1", "go-name=%E9lan"); result.Code != 200 ||
		!strings.Contains(result.Body.String(), `"go-name":"élan"`) {
		t.Fatal("Express URL-encoded bodies did not honor the declared character set")
	}
	if result := request("application/x-www-form-urlencoded; charset", "go-name=go-field"); result.Code != 400 {
		t.Fatal("Express accepted a malformed URL-encoded body media parameter")
	}
	if result := request(formMedia, strings.Repeat("go-value=q&", 101)); result.Code != 413 || !strings.Contains(result.Body.String(), "middleware.error.payloadTooLarge") {
		t.Fatal("an excessive field count did not produce its translated payload error")
	}
	if result := request("multipart/form-data; boundary=go-fixture", "go-streaming-upload"); result.Code != 200 ||
		result.Body.String() != `{"value":{},"wire":"go-streaming-upload"}` {
		t.Fatal("Express default parser consumed a route-specific multipart body")
	}
}
