// Package axios provides Molecule's interceptable HTTP bond using Go transports.
package axios

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"sync"

	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type Config struct {
	httpclient.NativeConfig
	// TransportClient supplies an existing Molecule transport to customize.
	TransportClient httpclient.Client
}

func (Config) String() string     { return "Axios-compatible HTTP configuration" }
func (c Config) GoString() string { return c.String() }

type Client struct {
	config    Config
	transport httpclient.Client
	requests  interceptors[httpclient.RequestInterceptor]
	responses interceptors[httpclient.ResponseInterceptor]
	failures  interceptors[httpclient.ErrorInterceptor]
}

var _ httpclient.Client = (*Client)(nil)

func (*Client) String() string     { return "Axios-compatible HTTP client" }
func (c *Client) GoString() string { return c.String() }

func New(config Config) (*Client, error) {
	config.Header = config.Header.Clone()
	transport := config.TransportClient
	if transport == nil {
		var err error
		native := config.NativeConfig
		native.PreserveBasePath, native.AppendQuery = true, true
		transport, err = httpclient.NewNative(native)
		if err != nil {
			return nil, err
		}
	}
	return &Client{config: config, transport: transport}, nil
}

// Create derives a client with its own interceptor registrations.
func (c *Client) Create(defaults Config) (*Client, error) {
	config := c.config
	if defaults.BaseURL != "" {
		config.BaseURL = defaults.BaseURL
	}
	if defaults.Timeout != 0 {
		config.Timeout = defaults.Timeout
	}
	if defaults.MaxResponseBytes != 0 {
		config.MaxResponseBytes = defaults.MaxResponseBytes
	}
	if defaults.Transport != nil {
		config.Transport = defaults.Transport
	}
	if defaults.Header != nil {
		config.Header = defaults.Header
	}
	if defaults.TransportClient != nil {
		config.TransportClient = defaults.TransportClient
	}
	config.RejectRedirects = config.RejectRedirects || defaults.RejectRedirects
	return New(config)
}

func (c *Client) AddRequestInterceptor(hook httpclient.RequestInterceptor) func() {
	if hook == nil {
		return func() {}
	}
	return c.requests.add(hook)
}

func (c *Client) AddResponseInterceptor(hook httpclient.ResponseInterceptor) func() {
	if hook == nil {
		return func() {}
	}
	return c.responses.add(hook)
}

func (c *Client) AddErrorInterceptor(hook httpclient.ErrorInterceptor) func() {
	if hook == nil {
		return func() {}
	}
	return c.failures.add(hook)
}

func (c *Client) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	var err error
	request.Header = request.Header.Clone()
	if request.Header == nil {
		request.Header = make(http.Header)
	}
	original := request.Query
	request.Query = make(url.Values, len(original))
	for key, values := range original {
		request.Query[key] = slices.Clone(values)
	}
	for _, hook := range c.requests.snapshot() {
		request, err = hook(ctx, request)
		if err != nil {
			return httpclient.Response{}, err
		}
	}
	response, err := c.transport.Do(ctx, request)
	if err == nil && (response.Status < 200 || response.Status >= 300) {
		err = &httpclient.Error{Code: "UPSTREAM_STATUS", Status: response.Status}
	}
	if err == nil {
		for _, hook := range c.responses.snapshot() {
			response, err = hook(ctx, response)
			if err != nil {
				break
			}
		}
	}
	if err != nil {
		err = safeFailure(ctx, response.Status, err)
		for _, hook := range c.failures.snapshot() {
			if next := hook(ctx, err); next != nil {
				err = next
			}
		}
	}
	return response, err
}

func safeFailure(ctx context.Context, status int, err error) error {
	var transport *httpclient.Error
	if errors.As(err, &transport) && transport != nil {
		switch transport.Code {
		case "CANCELED", "TIMEOUT", "TRANSPORT", "UPSTREAM_STATUS", "RESPONSE_TOO_LARGE", "INVALID_URL", "INVALID_BASE_URL",
			"OUTSIDE_ORIGIN", "INVALID_BODY", "INVALID_TIMEOUT", "INVALID_REQUEST", "INVALID_JSON":
			if transport.Aborted {
				return &httpclient.Error{Code: transport.Code, Status: transport.Status, Aborted: true, Cause: context.Canceled}
			}
			if transport.Timeout {
				return &httpclient.Error{Code: transport.Code, Status: transport.Status, Timeout: true, Cause: context.DeadlineExceeded}
			}
			return &httpclient.Error{Code: transport.Code, Status: transport.Status}
		}
	}
	if errors.Is(ctx.Err(), context.Canceled) || errors.Is(err, context.Canceled) {
		return &httpclient.Error{Code: "CANCELED", Aborted: true, Cause: context.Canceled}
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return &httpclient.Error{Code: "TIMEOUT", Timeout: true, Cause: context.DeadlineExceeded}
	}
	return &httpclient.Error{Code: "TRANSPORT", Status: status}
}

type interceptors[T any] struct {
	mutex sync.RWMutex
	hooks []*interceptor[T]
}

type interceptor[T any] struct{ run T }

func (list *interceptors[T]) add(run T) func() {
	item := &interceptor[T]{run: run}
	list.mutex.Lock()
	list.hooks = append(list.hooks, item)
	list.mutex.Unlock()
	return func() {
		list.mutex.Lock()
		defer list.mutex.Unlock()
		list.hooks = slices.DeleteFunc(list.hooks, func(hook *interceptor[T]) bool { return hook == item })
	}
}

func (list *interceptors[T]) snapshot() []T {
	list.mutex.RLock()
	defer list.mutex.RUnlock()
	hooks := make([]T, 0, len(list.hooks))
	for _, item := range list.hooks {
		hooks = append(hooks, item.run)
	}
	return hooks
}
