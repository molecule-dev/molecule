package breachcheck_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/cache/memory"
	"github.com/molecule-dev/molecule/go/utilities/breachcheck"
)

func TestPasswordRangeContract(t *testing.T) {
	const fixture = "go-public-breach-fixture"
	prefix, suffix := breachcheck.SplitDigest(fixture)
	if p, s := breachcheck.SplitDigest("password"); p != "5BAA6" || s != "1E4C9B93F3F0682250B6CF8331B7EE68FD8" {
		t.Fatal("digest did not match the HIBP range format")
	}
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != "GET" || r.URL.Path != "/range/"+prefix || r.URL.RawQuery != "" ||
			r.Header.Get("Add-Padding") != "true" || r.Header.Get("User-Agent") != "molecule-api-breach-check" {
			t.Error("only the digest prefix may be sent to a padded range lookup")
			w.WriteHeader(400)
			return
		}
		_, _ = fmt.Fprintf(w, "%s:0\r\n%s:42\r\n", strings.Repeat("B", 35), strings.ToLower(suffix))
	}))
	defer srv.Close()
	cache, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer cache.Close()
	checker, err := breachcheck.New(breachcheck.Config{Endpoint: srv.URL + "/range/", Cache: cache})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		result, err := checker.Check(t.Context(), fixture)
		if err != nil || !result.Pwned || result.Count != 42 {
			t.Fatalf("range did not match local suffix: %v", err)
		}
	}
	if requests.Load() != 1 || breachcheck.FindCount(strings.Repeat("B", 35)+":0", suffix) != 0 {
		t.Fatal("range caching or padded entries violated the contract")
	}
}

func TestBreachCheckFailsClosed(t *testing.T) {
	for _, fixture := range []struct {
		name   string
		status int
	}{
		{"upstream unavailable", 503}, {"invalid successful body", 200},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(fixture.status)
				_, _ = w.Write([]byte("go-private failure fixture"))
			}))
			defer srv.Close()
			checker, err := breachcheck.New(breachcheck.Config{Endpoint: srv.URL})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = checker.Check(t.Context(), "go-synthetic-private-input"); err == nil || strings.Contains(err.Error(), "private") {
				t.Fatal("breach check reported a successful result or leaked a detail")
			}
		})
	}
}

func TestPasswordRangeRedirectAndExplicitOptions(t *testing.T) {
	const fixture = "go-breach-public-test"
	prefix, suffix := breachcheck.SplitDigest(fixture)
	var forwarded atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/range/" + prefix:
			http.Redirect(w, r, "/go-redirect", http.StatusTemporaryRedirect)
		case "/go-redirect":
			forwarded.Add(1)
			fmt.Fprintf(w, "%s:0\r\n", suffix)
		case "/honest/" + prefix:
			if r.Header.Get("Add-Padding") != "" || r.Header.Get("User-Agent") != "go-fixture-agent" || r.URL.RawQuery != "" {
				t.Error("explicit padding or user-agent options changed the range contract")
			}
			fmt.Fprintf(w, "%s:0\r\n", suffix)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	if _, err := breachcheck.CheckPassword(t.Context(), fixture, breachcheck.Config{Endpoint: server.URL + "/range"}); err == nil || forwarded.Load() != 0 {
		t.Fatal("password range lookup followed an upstream redirect")
	}
	result, err := breachcheck.CheckPassword(t.Context(), fixture, breachcheck.Config{Endpoint: server.URL + "/honest", UserAgent: "go-fixture-agent", DisablePadding: true})
	if err != nil || result.Pwned || result.Count != 0 {
		t.Fatal("one-shot password range check did not honor its options")
	}
}

func TestPublicPasswordRangeLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_BREACH") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_BREACH=1 to call the public password range endpoint")
	}
	checker, err := breachcheck.New(breachcheck.Config{})
	if err != nil {
		t.Fatal(err)
	}
	result, err := checker.Check(t.Context(), "password")
	if err != nil || !result.Pwned || result.Count <= 0 {
		t.Fatalf("public password range could not verify the known fixture: %v", err)
	}
}
