package ltx

import (
	"bytes"
	"context"
	"encoding/base64"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/internal/publicnet"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const maxImageBytes = 32 << 20

var dataPrefix = regexp.MustCompile(`(?i)^data:[^;,]+;base64,`)
var uploadHeader = regexp.MustCompile(`^[A-Za-z0-9-]{1,128}$`)

type uploadTicket struct {
	URL     string            `json:"upload_url"`
	URI     string            `json:"storage_uri"`
	Headers map[string]string `json:"required_headers"`
}

func inputURI(raw string) (string, bool) {
	value := strings.TrimSpace(raw)
	target, err := url.Parse(value)
	if err != nil || len(value) > 8192 || target.User != nil || strings.ContainsAny(value, "\r\n\x00") {
		return "", false
	}
	switch strings.ToLower(target.Scheme) {
	case "http", "https":
		return value, target.Hostname() != ""
	case "ltx":
		return value, target.Host != "" || target.Path != "" || target.Opaque != ""
	default:
		return "", false
	}
}

func imageBytes(image aivideo.Media) ([]byte, string, error) {
	data := image.Data
	if image.Base64 != "" {
		if len(data) != 0 {
			return nil, "", badInput()
		}
		encoded := dataPrefix.ReplaceAllString(strings.TrimSpace(image.Base64), "")
		if len(encoded) > base64.StdEncoding.EncodedLen(maxImageBytes) {
			return nil, "", badInput()
		}
		var err error
		if data, err = base64.StdEncoding.DecodeString(encoded); err != nil {
			if data, err = base64.RawStdEncoding.DecodeString(encoded); err != nil {
				return nil, "", badInput()
			}
		}
	}
	if len(data) == 0 || len(data) > maxImageBytes {
		return nil, "", badInput()
	}
	mimeType := "image/png"
	switch {
	case bytes.HasPrefix(data, []byte{0xff, 0xd8, 0xff}):
		mimeType = "image/jpeg"
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		mimeType = "image/webp"
	}
	return data, mimeType, nil
}

func imageURI(ctx context.Context, cfg Config, wire vendorwire.Transport, image aivideo.Media) (string, error) {
	if image.URL != "" {
		value, valid := inputURI(image.URL)
		if !valid || len(image.Data) > 0 || image.Base64 != "" {
			return "", badInput()
		}
		return value, nil
	}
	data, mimeType, err := imageBytes(image)
	if err != nil {
		return "", err
	}
	ticket, err := call[uploadTicket](ctx, wire, cfg.APIKey, http.MethodPost, "/v1/upload", nil)
	if err != nil {
		return "", err
	}
	uri, valid := inputURI(ticket.URI)
	if !valid {
		return "", badResponse()
	}
	if err := upload(ctx, cfg, ticket, data, mimeType); err != nil {
		return "", err
	}
	return uri, nil
}

var publicUploadTransport = &http.Transport{
	DialContext:         publicnet.Dial(net.DefaultResolver, (&net.Dialer{Timeout: 10 * time.Second}).DialContext),
	TLSHandshakeTimeout: 10 * time.Second,
	IdleConnTimeout:     30 * time.Second,
	ForceAttemptHTTP2:   true,
}

func upload(ctx context.Context, cfg Config, ticket uploadTicket, data []byte, mimeType string) error {
	target, err := url.Parse(ticket.URL)
	if err != nil || target.User != nil || target.Hostname() == "" || target.Fragment != "" || len(ticket.URL) > 16384 ||
		len(ticket.Headers) > 40 {
		return badResponse()
	}
	base, _ := url.Parse(cfg.BaseURL)
	local := target.Scheme == "http" && base.Scheme == "http" && strings.EqualFold(target.Host, base.Host)
	if !local && (target.Scheme != "https" || !publicnet.AcceptableHost(target.Hostname())) {
		return badResponse()
	}
	bounded, cancel := context.WithTimeout(ctx, cfg.Timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(bounded, http.MethodPut, ticket.URL, bytes.NewReader(data))
	if err != nil {
		return badResponse()
	}
	for name, value := range ticket.Headers {
		if !uploadHeader.MatchString(name) || len(value) > 4096 || strings.ContainsAny(value, "\x00\r\n") ||
			strings.Contains(value, cfg.APIKey) {
			return badResponse()
		}
		switch strings.ToLower(name) {
		case "authorization", "proxy-authorization", "cookie", "host", "connection", "content-length", "transfer-encoding", "upgrade":
			return badResponse()
		}
		request.Header.Set(name, value)
	}
	request.Header.Set("Content-Type", mimeType)
	transport := cfg.UploadTransport
	if transport == nil && !local {
		transport = publicUploadTransport
	}
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	response, err := client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return &Failure{Cause: aivideo.ErrUpstream}
	}
	defer response.Body.Close()
	if status := response.StatusCode; status < 200 || status >= 300 {
		return &Failure{Status: status, Cause: aivideo.ErrUpstream}
	}
	return nil
}
