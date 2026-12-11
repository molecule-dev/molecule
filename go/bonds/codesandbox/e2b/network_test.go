package e2b

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestE2BNetworkScopeAndEgressObservations(t *testing.T) {
	const own = "go-network-sandbox"
	const foreign = "go-network-foreign"
	const scope = "go-network-scope"
	var updates atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") != "go-network-fixture-key" || r.Header.Get("X-Access-Token") != "" {
			t.Error("the network policy did not use the scoped control plane")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /sandboxes/" + own:
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: own, Metadata: map[string]string{scopeLabel: scope}})
		case "GET /sandboxes/" + foreign:
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: foreign, Metadata: map[string]string{scopeLabel: "go-other-scope"}})
		case "PUT /sandboxes/" + own + "/network":
			var observed network
			if json.NewDecoder(r.Body).Decode(&observed) != nil {
				t.Error("the E2B update did not contain a valid policy")
			}
			count := updates.Add(1)
			if count <= 2 && !reflect.DeepEqual(observed.DenyOut, []string{denyAllEgress}) {
				t.Error("the E2B update did not set deny-by-default")
			}
			if count == 1 && !reflect.DeepEqual(observed.AllowOut, []string{egressControl, "*.npmjs.org"}) {
				t.Error("the E2B update lost the allowed destinations")
			}
			if count >= 2 && (observed.AllowOut == nil || len(observed.AllowOut) != 0) {
				t.Error("the E2B update did not explicitly clear prior allowed destinations")
			}
			if count == 3 && !reflect.DeepEqual(observed.DenyOut, nonPublicIPv4) {
				t.Error("the E2B public policy did not retain its private-address restrictions")
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Error("the network policy used an unexpected endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	p, err := New(Config{Scope: scope, APIKey: "go-network-fixture-key", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	owned := &handle{provider: p, id: own}
	other := &handle{provider: p, id: foreign}
	if !errors.Is(owned.RestrictNetwork(ctx, []string{"0.0.0.0/0"}), codesandbox.ErrInput) ||
		!errors.Is(other.RestrictNetwork(ctx, []string{egressControl}), codesandbox.ErrNotFound) || updates.Load() != 0 {
		t.Fatal("the network update accepted an unrestricted or out-of-scope policy")
	}
	if owned.RestrictNetwork(ctx, []string{egressControl, "*.npmjs.org"}) != nil || owned.RestrictNetwork(ctx, nil) != nil || updates.Load() != 2 {
		t.Fatal("the network update could not enforce or clear the allowlist")
	}
	if owned.AllowPublicInternet(ctx) != nil || updates.Load() != 3 {
		t.Fatal("the explicitly selected public-only policy could not be applied")
	}
	for _, observation := range []struct {
		codes EgressProbeCodes
		state codesandbox.EgressState
	}{
		{EgressProbeCodes{"200", "000", "000"}, codesandbox.EgressFiltered},
		{EgressProbeCodes{"200", "301", "000"}, codesandbox.EgressOpen},
		{EgressProbeCodes{"000", "000", "403"}, codesandbox.EgressOpen},
		{EgressProbeCodes{"000", "000", "000"}, codesandbox.EgressInconclusive},
		{EgressProbeCodes{"200", "", "000"}, codesandbox.EgressInconclusive},
		{EgressProbeCodes{"200", "000", "601"}, codesandbox.EgressInconclusive},
	} {
		result := ClassifyEgressProbe(observation.codes)
		if result.State != observation.state || (result.Remediation == "") != (result.State == codesandbox.EgressFiltered) {
			t.Fatal("E2B confused a blocked, open, or incomplete egress observation")
		}
	}
	changed := NonPublicIPv4CIDRs()
	changed[0] = "0.0.0.0/0"
	if NonPublicIPv4CIDRs()[0] == changed[0] {
		t.Fatal("a caller changed the public network policy")
	}
}
