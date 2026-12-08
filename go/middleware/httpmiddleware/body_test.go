package httpmiddleware

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func runRequest(handler http.Handler, contentType, text string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/go-body", strings.NewReader(text))
	request.Header.Set("Content-Type", contentType)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func TestNativeBodyParser(t *testing.T) {
	raw := `{ "type": "go-json", "enabled":true }`
	parser := BodyParser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		value := ParsedBody(r)
		body, err := io.ReadAll(r.Body)
		if err != nil || string(body) != raw || string(value.Raw) != raw || value.Value.(map[string]any)["type"] != "go-json" {
			t.Fatal("parser did not preserve the exact request body for signature verification")
		}
		w.WriteHeader(204)
	}))
	if response := runRequest(parser, "application/vnd.go-test+json", raw); response.Code != 204 {
		t.Fatal("custom JSON media type was not parsed")
	}
	strict := false
	custom, err := NewJSONBodyParser(JSONBodyOptions{MaxBytes: 8, Strict: &strict, Types: []string{"application/go-data"}})
	if err != nil {
		t.Fatal(err)
	}
	handler := custom(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { WriteJSON(w, 200, ParsedBody(r).Value) }))
	if response := runRequest(handler, "application/go-data", `42`); response.Body.String() != "42" {
		t.Fatal("non-strict JSON did not accept a primitive")
	}
	if response := runRequest(handler, "application/go-data", `42 42`); response.Code != 400 {
		t.Fatal("JSON parser accepted multiple JSON values")
	}
	if response := runRequest(handler, "application/go-data", `{"large":1}`); response.Code != 413 {
		t.Fatal("custom body limit was not enforced")
	}
	form := BodyParser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { WriteJSON(w, 200, ParsedBody(r).Value) }))
	value := runRequest(form, "application/x-www-form-urlencoded; charset=UTF-8", "active=true&tags=%5B%22go%22%5D&entry=go-first&entry=go-last")
	if value.Body.String() != `{"active":true,"entry":"go-last","tags":["go"]}` {
		t.Fatal("URL-encoded form lost JSON value coercion or repeated-field order")
	}
	if response := runRequest(form, "application/x-www-form-urlencoded", strings.Repeat("x=go&", 101)); response.Code != 413 {
		t.Fatal("many small repeated fields exceeded the form limit without a refusal")
	}
	passThrough := BodyParser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		untouched, _ := io.ReadAll(r.Body)
		if string(untouched) != "go-unread" {
			t.Fatal("application-wide parser consumed a multipart request before its route")
		}
		w.WriteHeader(204)
	}))
	if response := runRequest(passThrough, "multipart/form-data; boundary=go-boundary", "go-unread"); response.Code != 204 {
		t.Fatal("multipart request failed to reach its own handler")
	}
}

func TestSignedCookieCompatibility(t *testing.T) {
	secret := rand.Text() + rand.Text()
	nextSecret := rand.Text() + rand.Text()
	signed, err := SignCookie(`j:{"user":"go-old-key"}`, secret)
	if err != nil {
		t.Fatal("could not sign test cookie")
	}
	newValue, err := SignCookie("go-new-key", nextSecret)
	if err != nil {
		t.Fatal("could not sign rotated cookie")
	}
	badValue := strings.Replace(signed, "go-old-key", "go-invalid", 1)
	parser, err := NewCookieParser(CookieOptions{Secrets: []string{nextSecret, secret}})
	if err != nil {
		t.Fatal(err)
	}
	handler := parser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		values := IncomingCookies(r)
		if values.Unsigned["plain"] != "go+value" || values.Signed["rotated"] != "go-new-key" ||
			!values.Rejected["tampered"] || !values.Rejected["duplicate"] || values.Unsigned["duplicate"] != nil || values.Unsigned["session"] != nil {
			t.Fatal("signed, unsigned, invalid and ambiguous cookies were not kept distinct")
		}
		user, ok := values.Signed["session"].(map[string]any)
		if !ok || user["user"] != "go-old-key" {
			t.Fatal("a compatible older secret or JSON cookie could not be read")
		}
		w.WriteHeader(204)
	}))
	request := httptest.NewRequest("GET", "/go-cookies", nil)
	request.Header.Set("Cookie", "plain=go+value; session="+url.PathEscape(signed)+"; rotated="+url.PathEscape(newValue)+
		"; tampered="+url.PathEscape(badValue)+"; duplicate=go-first; duplicate=go-second")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != 204 {
		t.Fatal("successful cookie parser did not invoke its handler")
	}
	if _, err := SignCookie("go-probe", ""); err == nil {
		t.Fatal("missing signing secret produced a cookie")
	}
}

type partFixture struct{ field, filename, media, text string }

func uploadRequest(t *testing.T, parts ...partFixture) *http.Request {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, value := range parts {
		metadata := make(textproto.MIMEHeader)
		disposition := `form-data; name="` + value.field + `"`
		if value.filename != "" {
			disposition += `; filename="` + value.filename + `"`
		}
		metadata.Set("Content-Disposition", disposition)
		if value.media != "" {
			metadata.Set("Content-Type", value.media)
		}
		part, err := writer.CreatePart(metadata)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(part, value.text); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest("POST", "/go-upload", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	return request
}

func TestNativeStreamingUpload(t *testing.T) {
	root := t.TempDir()
	storage, err := filesystem.Open(t.Context(), root, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer storage.Close()
	parser, err := NewUploadParser(UploadOptions{Field: "file", MaxFileBytes: 5, MaxFiles: 1, MaxFieldBytes: 5, MaxFields: 1,
		ContentTypes: []string{"text/plain", "image/*"}, Storage: func(*http.Request) uploads.Provider { return storage }})
	if err != nil {
		t.Fatal(err)
	}
	var id string
	next := func(status int, detach bool) http.Handler {
		return BodyParser(parser(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			files := ParsedUploads(r, "file")
			if len(files) != 1 || files[0].Size != 5 || files[0].Filename != "go-file.txt" || ParsedBody(r).Value.(map[string]string)["note"] != "go-ok" {
				t.Fatal("multipart metadata or bounded file bytes did not reach handler")
			}
			id = files[0].ID
			if detach {
				DetachUpload(r, id)
			}
			w.WriteHeader(status)
		})))
	}
	file := partFixture{"file", "go-file.txt", "text/plain", "go-01"}
	note := partFixture{field: "note", text: "go-ok"}
	recorder := httptest.NewRecorder()
	next(422, false).ServeHTTP(recorder, uploadRequest(t, file, note))
	if _, err := storage.Get(t.Context(), id); recorder.Code != 422 || !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("route failure did not delete stored upload")
	}
	recorder = httptest.NewRecorder()
	next(422, true).ServeHTTP(recorder, uploadRequest(t, file, note))
	retained, err := storage.Get(t.Context(), id)
	if err != nil {
		t.Fatal("middleware deleted a file already transferred to the handler")
	}
	data, err := io.ReadAll(retained)
	_ = retained.Close()
	if err != nil || string(data) != "go-01" {
		t.Fatal("stored file did not preserve stream contents")
	}
	if err := storage.Delete(t.Context(), id); err != nil {
		t.Fatal("could not remove the owned test upload")
	}
	for _, test := range []struct {
		parts []partFixture
		code  int
		key   string
	}{
		{[]partFixture{note}, 400, "fileMissing"},
		{[]partFixture{{"different", "go-file.txt", "text/plain", "go-01"}}, 400, "unexpectedFile"},
		{[]partFixture{file, file}, 413, "tooManyFiles"},
		{[]partFixture{{"file", "go-file.txt", "text/plain", "go-012"}}, 413, "fileTooLarge"},
		{[]partFixture{file, {field: "note", text: "go-too-long"}}, 413, "payloadTooLarge"},
		{[]partFixture{{"file", "go-file.txt", "application/pdf", "go"}}, 415, "fileTypeNotAllowed"},
		{[]partFixture{{"file", "go-file.svg", "image/svg+xml", "go"}}, 415, "fileTypeBlocked"},
	} {
		recorder := httptest.NewRecorder()
		parser(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("refused upload reached route") })).ServeHTTP(recorder, uploadRequest(t, test.parts...))
		var envelope ErrorBody
		if recorder.Code != test.code || json.Unmarshal(recorder.Body.Bytes(), &envelope) != nil || !strings.HasSuffix(envelope.ErrorKey, "."+test.key) {
			t.Fatalf("upload checked %s with status %d and key %s", test.key, recorder.Code, envelope.ErrorKey)
		}
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatal("at least one storage write survived rejection")
	}
}

type cancelingUpload struct {
	uploads.Provider
	cancel context.CancelFunc
}

func (s cancelingUpload) Upload(ctx context.Context, body uploads.Input) (uploads.File, error) {
	file, err := s.Provider.Upload(ctx, body)
	if err == nil {
		s.cancel()
	}
	return file, err
}

func TestCanceledUploadRollsBackBeforeHandler(t *testing.T) {
	directory := t.TempDir()
	storage, err := filesystem.Open(t.Context(), directory, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer storage.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	receiver := cancelingUpload{Provider: storage, cancel: cancel}
	parser, err := NewUploadParser(UploadOptions{Field: "file", Storage: func(*http.Request) uploads.Provider { return receiver }})
	if err != nil {
		t.Fatal(err)
	}
	request := uploadRequest(t, partFixture{"file", "go-canceled.txt", "text/plain", "go-before-cancel"}).WithContext(ctx)
	parser(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("disconnected request reached its upload route")
	})).ServeHTTP(httptest.NewRecorder(), request)
	if entries, err := os.ReadDir(directory); err != nil || len(entries) != 0 {
		t.Fatal("connection cancellation did not clean a committed test upload")
	}
}

type retryableUploadCleanup struct {
	uploads.Provider
	attempts int
}

var errUploadCleanup = errors.New("fixture cleanup failed once")

func (s *retryableUploadCleanup) Delete(ctx context.Context, id string) error {
	s.attempts++
	if s.attempts == 1 {
		return errUploadCleanup
	}
	return s.Provider.Delete(ctx, id)
}

func TestScopedUploadReceiveAndDiscard(t *testing.T) {
	var registry, other bond.Registry
	if uploads.HasProvider(&registry) || uploads.HasProvider(&other) {
		t.Fatal("an independent registry inherited storage")
	}
	if _, err := uploads.GetProvider(&registry); !errors.Is(err, uploads.ErrProvider) {
		t.Fatalf("missing storage returned an unexpected error: %v", err)
	}
	storage, err := filesystem.Open(t.Context(), t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer storage.Close()
	replacement, err := filesystem.Open(t.Context(), t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer replacement.Close()

	options := UploadOptions{Field: "file", ContentTypes: []string{"text/html"}}
	if _, err = ReceiveUploads(&registry, options); !errors.Is(err, uploads.ErrActiveType) {
		t.Fatal("route declared active uploads without opting in")
	}
	options.AllowActiveTypes = true
	receive, err := ReceiveUploads(&registry, options)
	if err != nil {
		t.Fatal(err)
	}
	active := partFixture{"file", "go-file.html", "text/html", "<html>go-readme</html>"}
	response := httptest.NewRecorder()
	receive(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("request without a storage bond reached the handler")
	})).ServeHTTP(response, uploadRequest(t, active))
	if response.Code != http.StatusInternalServerError {
		t.Fatal("missing storage was not a server error")
	}
	retrying := &retryableUploadCleanup{Provider: storage}
	if err = uploads.SetProvider(&registry, retrying); err != nil || !uploads.HasProvider(&registry) || uploads.HasProvider(&other) {
		t.Fatal("storage did not stay scoped to the registry")
	}
	var id string
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		files := uploads.GetUploads(r, "")
		if len(files) != 1 || len(uploads.GetUploads(r, "different")) != 0 || files[0].MIMEType != "text/html" {
			t.Fatal("stored files or field filtering are incorrect")
		}
		id = files[0].ID
		if err := uploads.SetProvider(&registry, replacement); err != nil {
			t.Fatal(err)
		}
		if err := uploads.DiscardUploads(r); !errors.Is(err, errUploadCleanup) || len(uploads.GetUploads(r, "file")) != 1 {
			t.Fatal("failed deletion lost the request's tracked file")
		}
		if err := uploads.DiscardUploads(r); err != nil || len(uploads.GetUploads(r, "file")) != 0 {
			t.Fatal("retry did not remove the stored file from the request")
		}
		w.WriteHeader(http.StatusNoContent)
	})
	response = httptest.NewRecorder()
	receive(handler).ServeHTTP(response, uploadRequest(t, active))
	if _, err := storage.Get(t.Context(), id); response.Code != http.StatusNoContent || !errors.Is(err, uploads.ErrMissing) || retrying.attempts != 2 {
		t.Fatal("cleanup did not stay with the original receiving provider")
	}
	if provider, err := uploads.GetProvider(&registry); err != nil || provider != replacement {
		t.Fatal("a later request would not see the replacement provider")
	}
}
