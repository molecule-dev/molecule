// Package breachcheck checks password exposure through HIBP's hash range API.
package breachcheck

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

// RangeCache coalesces requests for the same anonymized password range.
type RangeCache interface {
	GetOrSet(context.Context, string, func(context.Context) ([]byte, error), cache.Options) ([]byte, error)
}

// Config controls the endpoint, request timeout, and optional range cache.
type Config struct {
	Endpoint, UserAgent string
	Timeout, CacheTTL   time.Duration
	DisablePadding      bool
	Cache               RangeCache
	Client              httpclient.Client
}

// Result reports an exposure and its observed count.
type Result struct {
	Pwned bool  `json:"pwned"`
	Count int64 `json:"count"`
}

// Checker sends only the first five digest characters and checks the rest locally.
type Checker struct{ config Config }

// New configures HIBP with padded responses and bounded timeouts by default.
func New(config Config) (*Checker, error) {
	if config.Endpoint == "" {
		config.Endpoint = "https://api.pwnedpasswords.com/range"
	}
	if config.UserAgent == "" {
		config.UserAgent = "molecule-api-breach-check"
	}
	if config.Timeout == 0 {
		config.Timeout = 5 * time.Second
	}
	if config.CacheTTL == 0 {
		config.CacheTTL = time.Minute
	}
	config.Endpoint = strings.TrimRight(config.Endpoint, "/")
	endpoint, err := url.Parse(config.Endpoint)
	if err != nil || endpoint.Hostname() == "" || endpoint.User != nil || endpoint.RawQuery != "" || endpoint.ForceQuery || endpoint.Fragment != "" ||
		config.Timeout < 0 || config.CacheTTL < 0 || strings.ContainsAny(config.UserAgent, "\r\n") {
		return nil, errors.New("breach-check: invalid configuration")
	}
	host := endpoint.Hostname()
	ip := net.ParseIP(host)
	if endpoint.Scheme != "https" && !(endpoint.Scheme == "http" && (strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback())) {
		return nil, errors.New("breach-check: endpoint requires HTTPS outside loopback")
	}
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: config.Endpoint, Timeout: config.Timeout, MaxResponseBytes: 512 << 10})
		if err != nil {
			return nil, err
		}
	}
	return &Checker{config: config}, nil
}

// SplitDigest uses SHA-1 for compatibility with the HIBP lookup protocol.
func SplitDigest(password string) (prefix, suffix string) {
	digest := sha1.Sum([]byte(password))
	encoded := strings.ToUpper(hex.EncodeToString(digest[:]))
	return encoded[:5], encoded[5:]
}

func parseRange(body, suffix string) (count int64, valid int) {
	for line := range strings.SplitSeq(body, "\n") {
		tail, raw, present := strings.Cut(line, ":")
		if !present || len(tail) != 35 || strings.IndexFunc(tail, func(c rune) bool {
			return !(c >= '0' && c <= '9' || c >= 'A' && c <= 'F' || c >= 'a' && c <= 'f')
		}) >= 0 {
			continue
		}
		occurrences, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		if err == nil && occurrences >= 0 {
			valid++
			if strings.EqualFold(tail, suffix) {
				count = max(count, occurrences)
			}
		}
	}
	return count, valid
}

// FindCount returns the observed count from a range without any outbound I/O.
func FindCount(body, suffix string) int64 {
	count, _ := parseRange(body, suffix)
	return count
}

// Check returns an error when the service fails or returns no valid range data.
func (c *Checker) Check(ctx context.Context, password string) (Result, error) {
	if c.config.Client == nil {
		return Result{}, errors.New("breach-check: configure a checker first")
	}
	prefix, suffix := SplitDigest(password)
	cacheKey := "breach-check:" + prefix + ":padded"
	header := http.Header{"User-Agent": {c.config.UserAgent}}
	if c.config.DisablePadding {
		cacheKey = "breach-check:" + prefix + ":plain"
	} else {
		header.Set("Add-Padding", "true")
	}
	if c.config.Endpoint != "https://api.pwnedpasswords.com/range" {
		endpoint := sha256.Sum256([]byte(c.config.Endpoint))
		cacheKey += ":" + hex.EncodeToString(endpoint[:8])
	}
	fetch := func(ctx context.Context) ([]byte, error) {
		response, err := c.config.Client.Do(ctx, httpclient.Request{
			Method: http.MethodGet, URL: c.config.Endpoint + "/" + prefix, Header: header, Timeout: c.config.Timeout,
		})
		if err != nil || response.Status < 200 || response.Status >= 300 {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, &httpclient.Error{Code: "BREACH_CHECK_FAILED", Status: response.Status}
		}
		if _, valid := parseRange(string(response.Body), suffix); valid == 0 {
			return nil, errors.New("breach-check: invalid range response")
		}
		return response.Body, nil
	}
	var data []byte
	var err error
	if c.config.Cache == nil {
		data, err = fetch(ctx)
	} else {
		data, err = c.config.Cache.GetOrSet(ctx, cacheKey, fetch, cache.Options{TTL: c.config.CacheTTL})
	}
	if err != nil {
		return Result{}, err
	}
	count, valid := parseRange(string(data), suffix)
	if valid == 0 {
		return Result{}, errors.New("breach-check: invalid range response")
	}
	return Result{Pwned: count > 0, Count: count}, nil
}
