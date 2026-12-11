package user

import (
	"encoding/base64"
	"io"
	"net/http"
	"strings"
	"testing"
)

type avatarTransport func(*http.Request) (*http.Response, error)

func (f avatarTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestAvatarDownloadUsesOnlyBoundedPublicImages(t *testing.T) {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/axHqAAAAABJRU5ErkJggg=="
	pixel, err := base64.StdEncoding.DecodeString(png)
	if err != nil {
		t.Fatal(err)
	}
	response := func(code int, media string, payload io.Reader, req *http.Request) *http.Response {
		return &http.Response{StatusCode: code, Body: io.NopCloser(payload), Request: req, ContentLength: -1,
			Header: http.Header{"Content-Type": []string{media}}}
	}
	var requests int
	client := &http.Client{
		Transport: avatarTransport(func(r *http.Request) (*http.Response, error) {
			requests++
			if r.Method != http.MethodGet || r.URL.Scheme != "https" || r.URL.Host != "photos.example.invalid" {
				t.Fatal("avatar request escaped the expected HTTPS image host")
			}
			switch r.URL.Path {
			case "/go-photo":
				return response(200, "Image/PNG; charset=binary", strings.NewReader(string(pixel)), r), nil
			case "/go-wrong-body":
				return response(200, "image/png", strings.NewReader("<html>go-synthetic</html>"), r), nil
			case "/go-oversized":
				return response(200, "image/png", strings.NewReader(string(pixel)+strings.Repeat("x", maxAvatarBytes)), r), nil
			case "/go-nonimage":
				return response(200, "text/html", strings.NewReader(string(pixel)), r), nil
			case "/go-move", "/go-private", "/go-repeat":
				out := response(302, "", strings.NewReader(""), r)
				location := "/go-photo"
				if r.URL.Path == "/go-private" {
					location = "https://go-avatar.internal/photo"
				} else if r.URL.Path == "/go-repeat" {
					location = r.URL.Path
				}
				out.Header.Set("Location", location)
				return out, nil
			default:
				return response(404, "", strings.NewReader(""), r), nil
			}
		}),
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	const host = "https://photos.example.invalid"
	for _, tc := range []struct {
		url, want string
		requests  int
	}{
		{host + "/go-photo", "data:image/png;base64," + png, 1},
		{host + "/go-move", "data:image/png;base64," + png, 2},
		{host + "/go-private", "", 1},
		{host + "/go-wrong-body", "", 1},
		{host + "/go-oversized", "", 1},
		{host + "/go-nonimage", "", 1},
		{host + "/go-repeat", "", 4},
		{"http://photos.example.invalid/go-photo", "", 0},
		{"https://localhost/go-photo", "", 0},
		{"https://127.0.0.1/go-photo", "", 0},
		{"https://viewer@photos.example.invalid/go-photo", "", 0},
	} {
		requests = 0
		if got := fetchAvatar(t.Context(), tc.url, client); got != tc.want || requests != tc.requests {
			t.Errorf("avatar policy rejected or accepted the wrong fixture: %s", tc.url)
		}
	}
}
