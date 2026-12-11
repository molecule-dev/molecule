// Package uptime defines safe HTTP probe inputs and shared availability rules.
package uptime

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

const (
	Category                 = "uptime"
	MaxURLChars              = 2048
	MinTimeoutMS             = 1000
	MaxTimeoutMS             = 30_000
	DefaultTimeoutMS         = 10_000
	MaxExpectTextChars       = 256
	DefaultDegradedLatencyMS = 2000
	MaxDegradedLatencyMS     = 30_000
	MaxRedirects             = 3
	MaxBodyBytes             = 1_000_000
)

var ErrUnbonded = errors.New("uptime provider is not configured")

type Status string

const (
	Operational Status = "operational"
	Degraded    Status = "degraded"
	Down        Status = "down"
)

type Spec struct {
	URL               string  `json:"url"`
	Method            string  `json:"method,omitempty"`
	TimeoutMS         *int    `json:"timeoutMs,omitempty"`
	ExpectStatus      *int    `json:"expectStatus,omitempty"`
	ExpectText        *string `json:"expectText,omitempty"`
	DegradedLatencyMS *int    `json:"degradedLatencyMs,omitempty"`
}

type NormalizedSpec struct {
	URL               string  `json:"url"`
	Method            string  `json:"method"`
	TimeoutMS         int     `json:"timeoutMs"`
	ExpectStatus      *int    `json:"expectStatus,omitempty"`
	ExpectText        *string `json:"expectText,omitempty"`
	DegradedLatencyMS int     `json:"degradedLatencyMs"`
}

type TLSInfo struct {
	Subject       string `json:"subject,omitempty"`
	Issuer        string `json:"issuer,omitempty"`
	ValidTo       string `json:"validTo"`
	DaysRemaining int    `json:"daysRemaining"`
}

type Result struct {
	Status            Status            `json:"status"`
	CheckedAt         string            `json:"checkedAt"`
	URL               string            `json:"url"`
	Method            string            `json:"method,omitempty"`
	FinalURL          string            `json:"finalUrl,omitempty"`
	Redirects         *int              `json:"redirects,omitempty"`
	HTTPStatus        *int              `json:"httpStatus,omitempty"`
	LatencyMS         *int              `json:"latencyMs,omitempty"`
	TLS               *TLSInfo          `json:"tls,omitempty"`
	Headers           map[string]string `json:"headers,omitempty"`
	BodyBytesRead     *int              `json:"bodyBytesRead,omitempty"`
	ExpectTextMatched *bool             `json:"expectTextMatched,omitempty"`
	Message           string            `json:"message,omitempty"`
}

type Observation struct {
	Failure           string
	HTTPStatus        *int
	ExpectTextMatched *bool
	LatencyMS         *int
}

type Provider interface {
	Probe(context.Context, Spec) (Result, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func Probe(ctx context.Context, registry *bond.Registry, spec Spec) (Result, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result{}, err
	}
	return provider.Probe(ctx, spec)
}

func IsPublicIPv4(input string) bool {
	address, err := netip.ParseAddr(input)
	return err == nil && address.Is4() && publicnet.PublicIP(address)
}

func IsPublicIPv6(input string) bool {
	address, err := netip.ParseAddr(input)
	return err == nil && address.Is6() && publicnet.PublicIP(address)
}

func IPv6Bytes(input string) ([16]byte, bool) {
	address, err := netip.ParseAddr(input)
	if err != nil || !address.Is6() || address.Zone() != "" {
		return [16]byte{}, false
	}
	return address.As16(), true
}

func IsDialable(addresses []netip.Addr) bool { return publicnet.Dialable(addresses) }

// ResolvePublicAddress returns the first checked address. Use this literal for the connection.
func ResolvePublicAddress(ctx context.Context, hostname string) (netip.Addr, error) {
	addresses, err := publicnet.Resolve(ctx, nil, hostname)
	if err != nil {
		return netip.Addr{}, err
	}
	return addresses[0], nil
}

func Normalize(spec Spec) (NormalizedSpec, error) {
	if spec.URL == "" || units(spec.URL) > MaxURLChars {
		return NormalizedSpec{}, errors.New(`"url" must be 1-2048 characters.`)
	}
	if _, err := Target(spec.URL); err != nil {
		return NormalizedSpec{}, err
	}
	method := spec.Method
	if method == "" {
		method = http.MethodGet
	}
	if method != http.MethodGet && method != http.MethodHead {
		return NormalizedSpec{}, errors.New(`"method" must be "GET" or "HEAD".`)
	}
	timeout, degraded := DefaultTimeoutMS, DefaultDegradedLatencyMS
	if spec.TimeoutMS != nil {
		timeout = *spec.TimeoutMS
		if timeout < MinTimeoutMS || timeout > MaxTimeoutMS {
			return NormalizedSpec{}, errors.New(`"timeoutMs" must be an integer from 1000 to 30000.`)
		}
	}
	var expected *int
	if spec.ExpectStatus != nil {
		status := *spec.ExpectStatus
		if status < 100 || status > 599 {
			return NormalizedSpec{}, errors.New(`"expectStatus" must be an integer from 100 to 599.`)
		}
		expected = &status
	}
	var text *string
	if spec.ExpectText != nil {
		value := *spec.ExpectText
		if value == "" || units(value) > MaxExpectTextChars {
			return NormalizedSpec{}, errors.New(`"expectText" must be 1-256 characters.`)
		}
		if method == http.MethodHead {
			return NormalizedSpec{}, errors.New(`"expectText" needs the body — HEAD carries none; use GET.`)
		}
		text = &value
	}
	if spec.DegradedLatencyMS != nil {
		degraded = *spec.DegradedLatencyMS
		if degraded < 0 || degraded > MaxDegradedLatencyMS {
			return NormalizedSpec{}, errors.New(`"degradedLatencyMs" must be an integer from 0 to 30000.`)
		}
	}
	return NormalizedSpec{URL: spec.URL, Method: method, TimeoutMS: timeout, ExpectStatus: expected,
		ExpectText: text, DegradedLatencyMS: degraded}, nil
}

// Target parses an HTTP destination without user credentials or zone IDs.
func Target(raw string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.Opaque != "" ||
		strings.ContainsAny(parsed.Hostname(), "%\\/") || parsed.Port() == "0" ||
		(parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, errors.New(`"url" must be an absolute http(s) URL.`)
	}
	if port := parsed.Port(); port != "" {
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65_535 {
			return nil, errors.New(`"url" must be an absolute http(s) URL.`)
		}
	}
	return parsed, nil
}

func Derive(observed Observation, spec NormalizedSpec) (Status, string) {
	if observed.Failure != "" {
		return Down, observed.Failure
	}
	if observed.HTTPStatus == nil {
		return Down, "No response arrived."
	}
	code := *observed.HTTPStatus
	status, message := Operational, ""
	switch {
	case spec.ExpectStatus != nil:
		if code != *spec.ExpectStatus {
			status, message = Down, fmt.Sprintf(`"expectStatus" wanted %d, got %d.`, *spec.ExpectStatus, code)
		}
	case code >= 200 && code <= 299:
	case code >= 300 && code <= 399:
		status, message = Degraded, fmt.Sprintf("Ended on a redirect status (%d).", code)
	default:
		status, message = Down, fmt.Sprintf("HTTP %d.", code)
	}
	if spec.ExpectText != nil && observed.ExpectTextMatched != nil && !*observed.ExpectTextMatched {
		if message != "" {
			message = " — " + message
		}
		return Down, fmt.Sprintf(`"expectText" not found in the first %d bytes%s.`, MaxBodyBytes, message)
	}
	if status == Operational && observed.LatencyMS != nil && *observed.LatencyMS > spec.DegradedLatencyMS {
		return Degraded, fmt.Sprintf("Responded in %dms (degraded threshold %dms).", *observed.LatencyMS, spec.DegradedLatencyMS)
	}
	return status, message
}

func units(input string) int { return len(utf16.Encode([]rune(input))) }
