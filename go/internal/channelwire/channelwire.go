// Package channelwire shares bounded channel HTTP and inbound helpers.
package channelwire

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func Request[T any](ctx context.Context, wire vendorwire.Transport, method, path, authentication string, body any) (T, error) {
	var value T
	header := make(http.Header)
	if authentication != "" {
		header.Set("Authorization", authentication)
	}
	response, err := wire.Do(ctx, httpclient.Request{Method: method, URL: path, Header: header, Body: body})
	if err != nil {
		return value, err
	}
	if json.Unmarshal(response.Body, &value) != nil {
		return value, fmt.Errorf("%w: invalid response", channel.ErrUpstream)
	}
	return value, nil
}

// Header returns a value only when exactly one case-insensitive header is present.
func Header(headers http.Header, name string) string {
	var value string
	matches := 0
	for candidate, entries := range headers {
		if !strings.EqualFold(name, candidate) {
			continue
		}
		matches += len(entries)
		if len(entries) == 1 {
			value = entries[0]
		}
	}
	if matches != 1 {
		return ""
	}
	return value
}

func ParseObject(raw []byte, target any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || len(raw) > channel.MaxInboundBytes || trimmed[0] != '{' || json.Unmarshal(trimmed, target) != nil {
		return channel.ErrInvalidMessage
	}
	return nil
}

func Segment(raw string) (string, error) {
	if raw == "" || raw == "." || raw == ".." || strings.ContainsAny(raw, "/\\\r\n") || len(raw) > 1024 {
		return "", channel.ErrInvalidMessage
	}
	return url.PathEscape(raw), nil
}

func UnixSeconds(source string, fallback time.Time) time.Time {
	seconds, err := strconv.ParseFloat(source, 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || seconds > 253402300799 {
		return fallback.UTC()
	}
	return time.UnixMilli(int64(seconds * 1000)).UTC()
}

func Fresh(clock func() time.Time, source string, tolerance time.Duration) bool {
	stamp, err := strconv.ParseInt(source, 10, 64)
	if err != nil || stamp <= 0 {
		return false
	}
	age := clock().Sub(time.Unix(stamp, 0))
	return age >= -tolerance && age <= tolerance
}
