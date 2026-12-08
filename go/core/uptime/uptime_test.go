package uptime

import (
	"encoding/json"
	"net/netip"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestTypeScriptUptimeContract(t *testing.T) {
	raw, err := os.ReadFile("testdata/contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		Probe []struct {
			Input      Spec
			Validation struct {
				OK      bool
				Spec    NormalizedSpec
				Message string
			}
			Verdicts []struct {
				Observation Observation
				Result      struct {
					Status  Status
					Message string
				}
			}
		}
		IPv4 []struct {
			Value  string
			Public bool
		}
		IPv6 []struct {
			Value  string
			Public bool
			Bytes  *[16]byte
		}
	}
	if json.Unmarshal(raw, &contract) != nil || len(contract.Probe) == 0 || len(contract.IPv4) == 0 || len(contract.IPv6) == 0 {
		t.Fatal("invalid TypeScript uptime fixture")
	}
	for index, fixture := range contract.Probe {
		spec, err := Normalize(fixture.Input)
		if !fixture.Validation.OK {
			if err == nil || err.Error() != fixture.Validation.Message {
				t.Fatalf("validation error for case %d: got %v, want %s", index, err, fixture.Validation.Message)
			}
			continue
		}
		if err != nil || !reflect.DeepEqual(spec, fixture.Validation.Spec) {
			t.Fatalf("normalized spec differed from TypeScript in case %d: %v", index, err)
		}
		for _, verdict := range fixture.Verdicts {
			status, message := Derive(verdict.Observation, spec)
			if status != verdict.Result.Status || message != verdict.Result.Message {
				t.Fatalf("verdict differed from TypeScript in case %d: %s %q", index, status, message)
			}
		}
	}
	for _, fixture := range contract.IPv4 {
		if IsPublicIPv4(fixture.Value) != fixture.Public {
			t.Fatalf("IPv4 policy differed for %s", fixture.Value)
		}
	}
	for _, fixture := range contract.IPv6 {
		address, ok := IPv6Bytes(fixture.Value)
		if IsPublicIPv6(fixture.Value) != fixture.Public || ok != (fixture.Bytes != nil) || (ok && address != *fixture.Bytes) {
			t.Fatalf("IPv6 parsing or public policy differed for %s", fixture.Value)
		}
	}
}

func TestPublicAddressContract(t *testing.T) {
	ipv4 := netip.MustParseAddr("93.184.216.34")
	ipv6 := netip.MustParseAddr("2606:4700:4700::1111")
	if !IsPublicIPv4(ipv4.String()) || IsPublicIPv4(ipv6.String()) || !IsPublicIPv6(ipv6.String()) || IsPublicIPv6(ipv4.String()) {
		t.Fatal("public address classifier did not respect address families")
	}
	if result, ok := IPv6Bytes("::ffff:93.184.216.34"); !ok || result != [16]byte{10: 255, 11: 255, 12: 93, 13: 184, 14: 216, 15: 34} {
		t.Fatal("IPv6 parser lost the bytes of a dotted IPv4-mapped address")
	}
	if !IsDialable([]netip.Addr{ipv4, ipv6}) || IsDialable([]netip.Addr{ipv4, netip.MustParseAddr("fe80::1")}) {
		t.Fatal("all DNS answers must pass the policy")
	}
	if resolved, err := ResolvePublicAddress(t.Context(), ipv4.String()); err != nil || resolved != ipv4 {
		t.Fatal("public literal required lookups or changed the connection target")
	}
	if _, err := ResolvePublicAddress(t.Context(), "localhost"); err == nil {
		t.Fatal("loopback hostname passed the public address policy")
	}
}

func TestUptimeNormalizationAndVerdict(t *testing.T) {
	address := "https://example.com/go-uptime"
	text := "go-contract"
	zero, invalid := 0, 60_000
	for _, input := range []Spec{
		{URL: ""}, {URL: "file:///tmp/go-fixture"}, {URL: "http://example.com:65536"},
		{URL: "https://operator@example.com"}, {URL: "https://[fe80::1%25bad]"},
		{URL: address, TimeoutMS: &zero}, {URL: address, DegradedLatencyMS: &invalid},
		{URL: address, Method: "HEAD", ExpectText: &text},
	} {
		if _, err := Normalize(input); err == nil {
			t.Fatal("uptime accepted an invalid probe")
		}
	}
	spec, err := Normalize(Spec{URL: address, DegradedLatencyMS: &zero, ExpectText: &text})
	if err != nil || spec.Method != "GET" || spec.TimeoutMS != 10_000 || spec.DegradedLatencyMS != 0 {
		t.Fatal("uptime normalization lost defaults or an explicitly zero threshold")
	}
	ok, redirect, down, latency := 200, 307, 503, 1
	yes, no := true, false
	for _, example := range []struct {
		observation Observation
		status      Status
		message     string
	}{
		{Observation{HTTPStatus: &ok, ExpectTextMatched: &yes}, Operational, ""},
		{Observation{HTTPStatus: &ok, LatencyMS: &latency}, Degraded, "threshold 0ms"},
		{Observation{HTTPStatus: &redirect}, Degraded, "redirect"},
		{Observation{HTTPStatus: &down, ExpectTextMatched: &no}, Down, "first 1000000 bytes"},
		{Observation{Failure: "go-probe-failed"}, Down, "go-probe-failed"},
	} {
		got, message := Derive(example.observation, spec)
		if got != example.status || !strings.Contains(message, example.message) {
			t.Fatal("uptime verdict did not match observed facts")
		}
	}
}
