package docker

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type unknownDaemon struct{ t *testing.T }

func (d unknownDaemon) Do(context.Context, httpclient.Request) (httpclient.Response, error) {
	d.t.Fatal("capacity queried an endpoint without a managed local Docker socket")
	return httpclient.Response{}, nil
}

func TestDockerCapacityDistinguishesUnknownAndZero(t *testing.T) {
	for _, fixture := range []struct {
		input string
		bytes uint64
		known bool
	}{
		{"MemFree: 1 kB\nMemAvailable: 15 kB\n", 15360, true},
		{"MemAvailable: 0 kB\n", 0, true},
		{"MemAvailable: 18446744073709551615 kB\n", 0, false},
		{"MemFree: 2 kB\n", 0, false},
	} {
		measured := memoryAvailableBytes(fixture.input)
		if (measured != nil) != fixture.known || measured != nil && *measured != fixture.bytes {
			t.Fatal("Docker memory measurement conflated an unavailable value and zero")
		}
	}
	provider, err := New(Config{Scope: "go-capacity-test", Client: unknownDaemon{t}})
	if err != nil {
		t.Fatal("could not connect to the Docker capacity fixture")
	}
	report, err := provider.Capacity(t.Context())
	encoded, encodeErr := json.Marshal(report)
	if err != nil || encodeErr != nil || report.Detail == "" || !strings.Contains(string(encoded), `"admits":null`) ||
		!strings.Contains(string(encoded), `"headroom":{}`) {
		t.Fatal("unknown daemon reported fabricated capacity")
	}
}

func TestLiveDockerCapacity(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1" {
		t.Skip("set MOLECULE_TEST_DOCKER_SANDBOX=1 for Docker capacity verification")
	}
	provider, err := New(Config{Scope: "go-capacity-live"})
	if err != nil {
		t.Fatal("could not configure the local Docker provider")
	}
	if _, err := provider.api(t.Context(), httpclient.Request{Method: http.MethodGet, URL: dockerOrigin + "/_ping"}, nil); err != nil {
		t.Fatal("local Docker Engine did not answer the capacity check")
	}
	report, err := provider.Capacity(t.Context())
	if err != nil || report.Admits != nil || report.Headroom.MemoryBytes == nil || report.Detail == "" {
		t.Fatal("live Docker capacity did not report local memory or omitted its measurement detail")
	}
}
