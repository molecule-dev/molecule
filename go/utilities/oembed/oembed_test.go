package oembed

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
)

func TestOEmbedUsesProviderOverridesAndNormalizesMedia(t *testing.T) {
	var matches atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		matches.Add(1)
		if r.URL.Path != "/go-embed" || r.URL.Query().Get("url") != "https://youtu.be/go-video" ||
			r.URL.Query().Get("maxwidth") != "800" || r.URL.Query().Get("fixed") != "go-test" ||
			r.Header.Get("User-Agent") != DefaultUserAgent {
			t.Error("override endpoint did not preserve the provider query and target URL")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"type":"video","width":"640","title":"Go video","extension":true,
			"html":"<iframe src='https://media.example.test/go-video' allowfullscreen onload='go-test()'></iframe><script>go-script()</script>"}`))
	}))
	defer server.Close()
	client, err := New(Config{AllowPrivateNetworks: true, MaxWidth: 800, Providers: []Provider{{
		Name: "go-override", Match: regexp.MustCompile(`^https://youtu\.be/`), Endpoint: server.URL + "/go-embed?fixed=go-test",
	}}})
	if err != nil {
		t.Fatal(err)
	}
	out, err := client.Fetch(t.Context(), "https://youtu.be/go-video")
	media, _ := out["html"].(string)
	if err != nil || matches.Load() != 1 || out["version"] != "1.0" || out["width"] != uint64(640) || out["extension"] != true ||
		!strings.Contains(media, `src="https://media.example.test/go-video"`) || !strings.Contains(media, "sandbox=") ||
		strings.Contains(media, "onload") || strings.Contains(media, "script>") {
		t.Fatal("override result did not preserve safe embed properties")
	}
}

func TestOEmbedDiscoversEndpointAndRejectsUnsupportedReplies(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/go-doc":
			if !strings.HasPrefix(r.Header.Get("Accept"), "text/html") {
				t.Error("discovery did not advertise its HTML contract")
			}
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(`<head><link rel="alternate" href="./go-json" type="application/json+oembed"></head>`))
		case "/go-json":
			if !strings.HasPrefix(r.Header.Get("Accept"), "application/json") {
				t.Error("oEmbed extraction did not advertise its JSON contract")
			}
			if r.URL.Query().Get("maxheight") != "500" {
				t.Error("dimension was not forwarded to the discovered endpoint")
			}
			w.Header().Set("Content-Type", "text/javascript")
			_, _ = w.Write([]byte(`{"type":"link","version":"1.0","title":"Go text"}`))
		default:
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<title>Go only</title>"))
		}
	}))
	defer server.Close()
	client, err := New(Config{AllowPrivateNetworks: true, MaxHeight: 500})
	if err != nil {
		t.Fatal(err)
	}
	ok, err := client.Fetch(t.Context(), server.URL+"/go-doc")
	if err != nil || ok["title"] != "Go text" || ok["type"] != "link" {
		t.Fatal("relative oEmbed discovery did not return a normalized result")
	}
	_, err = client.Fetch(t.Context(), server.URL+"/go-missing")
	var failure *Failure
	if !errors.As(err, &failure) || failure.Code != NoEndpoint {
		t.Fatal("a document without discovery did not return the expected code")
	}
	for _, data := range []string{`null`, `{}`, `{"type":["invalid"]}`, `{"type":"rich"} false`} {
		if _, err := Parse([]byte(data)); !errors.As(err, &failure) || failure.Code != Invalid {
			t.Fatal("malformed oEmbed envelope was accepted")
		}
	}
	pared := Sanitize(`<blockquote><a href='https://example.test/go-post' onmouseover='go-test'>Go &amp; Test</a>
		<img src='data:image/png;base64,abc'><iframe srcdoc='go-invalid'></iframe><form action='https://example.test'></form></blockquote>`)
	if !strings.Contains(pared, "Go &amp; Test") || !strings.Contains(pared, "https://example.test/go-post") ||
		strings.Contains(pared, "onmouseover") || strings.Contains(pared, "data:image") ||
		strings.Contains(pared, "srcdoc") || strings.Contains(pared, "<form") {
		t.Fatal("untrusted markup survived the display allowlist")
	}
}

func TestOEmbedPublicDiscoveryAndProviderCatalog(t *testing.T) {
	const page = "https://go-embed.example.test/content/article"
	if out := Discover(`<head><link href="../go-json?a=1&amp;b=2" type="application/json+oembed"></head>`, page); out !=
		"https://go-embed.example.test/go-json?a=1&b=2" {
		t.Fatal("discover did not normalize the relative endpoint")
	}
	if out := Discover(`<body><link href="https://example.test/go-invalid" type="application/json+oembed"></body>`, page); out != "" {
		t.Fatal("discover accepted a discovery link outside the head")
	}
	providers := BuiltinProviders()
	if len(providers) != 7 {
		t.Fatal("standard oEmbed catalog is incomplete")
	}
	providers[0].Endpoint = "https://example.test/go-replaced"
	youtube, present := FindProvider("https://www.youtube.com/watch?v=go-fixture", nil)
	if !present || youtube.Name != "YouTube" || youtube.Endpoint == providers[0].Endpoint {
		t.Fatal("caller changes affected shared built-in provider configuration")
	}
	for _, fixture := range []struct{ raw, name string }{
		{"https://youtu.be/go-fixture", "YouTube"}, {"https://vimeo.com/123", "Vimeo"},
		{"https://x.com/go-fixture/status/123", "Twitter"}, {"https://soundcloud.com/go-fixture", "SoundCloud"},
		{"https://open.spotify.com/album/go-fixture", "Spotify"}, {"https://codepen.io/go-user/pen/go-fixture", "CodePen"},
	} {
		if match, ok := FindProvider(fixture.raw, nil); !ok || match.Name != fixture.name {
			t.Fatal("default provider pattern did not match its documented URL")
		}
	}
	if _, present := FindProvider(page, []Provider{{Name: "go-absent-matcher"}}); present {
		t.Fatal("missing provider matcher claimed an unrelated origin")
	}
}
