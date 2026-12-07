package vendorwire

import (
	"context"
	"errors"
	"net/url"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
)

// Endpoint keeps delivery scoped to one configured URL, including its path
// and query parameters.
type Endpoint struct {
	wire  Transport
	path  string
	query url.Values
}

func NewEndpoint(raw string, timeout time.Duration, client httpclient.Client) (Endpoint, error) {
	target, err := url.Parse(raw)
	if err != nil || target.User != nil || target.Fragment != "" {
		return Endpoint{}, errors.New("provider HTTP: invalid endpoint")
	}
	query, err := url.ParseQuery(target.RawQuery)
	if err != nil {
		return Endpoint{}, errors.New("provider HTTP: invalid endpoint query")
	}
	wire, err := New(target.Scheme+"://"+target.Host, timeout, client)
	if err != nil {
		return Endpoint{}, err
	}
	return Endpoint{wire: wire, path: target.EscapedPath(), query: query}, nil
}

func (e Endpoint) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	request.URL, request.Query = e.path, e.query
	return e.wire.Do(ctx, request)
}
