// Package fetch performs bounded HTTP uptime checks from this process.
package fetch

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strings"
	"syscall"
	"time"

	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/internal/publicnet"
	"golang.org/x/text/encoding/unicode"
)

// Resolver supplies candidate addresses. The provider verifies each address before dialing.
type Resolver = publicnet.Resolver

type Config struct {
	// AllowPrivateTargets permits trusted, operator-configured internal probes.
	// Keep it false on any path that accepts user-supplied URLs.
	AllowPrivateTargets bool
	UserAgent           string
	Roots               *x509.CertPool
	Resolver            Resolver
}

type Provider struct {
	client    *http.Client
	userAgent string
}

var _ uptime.Provider = (*Provider)(nil)

func New(config Config) *Provider {
	if config.UserAgent == "" {
		config.UserAgent = "molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)"
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	dial := dialer.DialContext
	if !config.AllowPrivateTargets {
		dial = publicnet.Dial(config.Resolver, dial)
	}
	transport := &http.Transport{
		DialContext:            dial,
		TLSHandshakeTimeout:    5 * time.Second,
		ForceAttemptHTTP2:      true,
		DisableKeepAlives:      true,
		DisableCompression:     true,
		MaxResponseHeaderBytes: 32 << 10,
	}
	if config.Roots != nil {
		transport.TLSClientConfig = &tls.Config{RootCAs: config.Roots.Clone(), MinVersion: tls.VersionTLS12}
	}
	return &Provider{client: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}, userAgent: config.UserAgent}
}

func (p *Provider) Probe(ctx context.Context, input uptime.Spec) (uptime.Result, error) {
	spec, err := uptime.Normalize(input)
	if err != nil {
		return uptime.Result{}, err
	}
	initial, _ := uptime.Target(spec.URL)
	current := initial
	started := time.Now()
	budget, cancel := context.WithTimeout(ctx, time.Duration(spec.TimeoutMS)*time.Millisecond)
	defer cancel()
	method, redirected := spec.Method, 0
	result := uptime.Result{URL: spec.URL, Method: method}
	fail := func(message string) (uptime.Result, error) {
		if ctx.Err() != nil {
			return uptime.Result{}, ctx.Err()
		}
		if errors.Is(budget.Err(), context.DeadlineExceeded) {
			message = fmt.Sprintf("Timed out after %dms.", spec.TimeoutMS)
		}
		result.Status, result.Message = uptime.Down, message
		result.CheckedAt = iso(time.Now())
		return result, nil
	}
	for {
		request, err := http.NewRequestWithContext(budget, method, current.String(), nil)
		if err != nil {
			return fail("Could not construct an HTTP request.")
		}
		request.Header.Set("User-Agent", p.userAgent)
		request.Header.Set("Accept", "*/*")
		response, err := p.client.Do(request)
		if err != nil {
			if errors.Is(err, publicnet.ErrDestination) {
				return fail(fmt.Sprintf("%q does not resolve to a public address — refused.", current.Hostname()))
			}
			return fail(connectionFailure(err))
		}
		if location := response.Header.Get("Location"); shouldFollow(response.StatusCode) && location != "" && redirected < uptime.MaxRedirects {
			next, err := response.Location()
			_ = response.Body.Close()
			if err != nil {
				return fail("Redirect to an invalid URL.")
			}
			if next.Scheme != "http" && next.Scheme != "https" {
				return fail("Redirect to a non-http(s) URL — refused.")
			}
			next, err = uptime.Target(next.String())
			if err != nil {
				return fail("Redirect to an invalid URL — refused.")
			}
			if response.StatusCode == http.StatusSeeOther && method == http.MethodHead {
				method = http.MethodGet
			}
			redirected++
			current = next
			result.Method, result.FinalURL, result.Redirects = method, current.String(), ptr(redirected)
			continue
		}
		body, err := io.ReadAll(io.LimitReader(response.Body, uptime.MaxBodyBytes))
		_ = response.Body.Close()
		if err != nil {
			return fail("Response body failed to read.")
		}
		if err := budget.Err(); err != nil {
			return fail("Request failed.")
		}
		now := time.Now()
		result.LatencyMS = ptr(int(now.Sub(started).Milliseconds()))
		result.CheckedAt = iso(now)
		result.Redirects = ptr(redirected)
		result.HTTPStatus = ptr(response.StatusCode)
		result.BodyBytesRead = ptr(len(body))
		result.Headers = echoedHeaders(response.Header)
		result.TLS = tlsSummary(response.TLS, now)
		if spec.ExpectText != nil {
			decoded, err := unicode.UTF8.NewDecoder().Bytes(body)
			if err != nil {
				return fail("Response body failed to read.")
			}
			result.ExpectTextMatched = ptr(bytes.Contains(decoded, []byte(*spec.ExpectText)))
		}
		result.Status, result.Message = uptime.Derive(uptime.Observation{
			HTTPStatus: result.HTTPStatus, ExpectTextMatched: result.ExpectTextMatched, LatencyMS: result.LatencyMS,
		}, spec)
		return result, nil
	}
}

// Report recognizable failure codes without echoing raw URLs or transport errors.
func connectionFailure(err error) string {
	var invalid x509.CertificateInvalidError
	var hostname x509.HostnameError
	var authority x509.UnknownAuthorityError
	switch {
	case errors.As(err, &invalid):
		if invalid.Reason == x509.Expired {
			return "CERT_HAS_EXPIRED"
		}
		return "TLS certificate is invalid."
	case errors.As(err, &hostname):
		return "ERR_TLS_CERT_ALTNAME_INVALID"
	case errors.As(err, &authority):
		return "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "ECONNREFUSED"
	case errors.Is(err, syscall.ECONNRESET):
		return "ECONNRESET"
	default:
		return "Request failed."
	}
}

func shouldFollow(status int) bool {
	switch status {
	case 301, 302, 303, 307, 308:
		return true
	default:
		return false
	}
}

func echoedHeaders(headers http.Header) map[string]string {
	result := make(map[string]string)
	for _, name := range []string{"content-type", "server", "content-length", "location"} {
		if value := headers.Get(name); value != "" {
			result[name] = strings.TrimSpace(value)
		}
	}
	return result
}

func tlsSummary(state *tls.ConnectionState, now time.Time) *uptime.TLSInfo {
	if state == nil || len(state.PeerCertificates) == 0 {
		return nil
	}
	leaf := state.PeerCertificates[0]
	result := &uptime.TLSInfo{Subject: leaf.Subject.CommonName, ValidTo: iso(leaf.NotAfter),
		DaysRemaining: int(math.Floor(leaf.NotAfter.Sub(now).Hours() / 24))}
	if len(leaf.Issuer.Organization) != 0 {
		result.Issuer = leaf.Issuer.Organization[0]
	}
	return result
}

func iso(instant time.Time) string { return instant.UTC().Format("2006-01-02T15:04:05.000Z") }
func ptr[T any](value T) *T        { return &value }
