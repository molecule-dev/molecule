package uptime

import (
	"strings"
	"testing"
)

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
