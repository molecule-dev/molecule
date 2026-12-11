package e2b

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const maxFileBytes = 16 << 20

type guest struct {
	endpoint string
	token    string
	version  string
	client   httpclient.Client
}

type handle struct {
	provider  *Provider
	id        string
	lifecycle sync.Mutex
	mu        sync.RWMutex
	guest     guest
}

var _ codesandbox.Sandbox = (*handle)(nil)
var _ codesandbox.LifecycleController = (*handle)(nil)
var _ codesandbox.Hibernator = (*handle)(nil)
var _ codesandbox.Resumer = (*handle)(nil)

func (*Provider) String() string   { return "E2B provider" }
func (*Provider) GoString() string { return "E2B provider" }
func (*handle) String() string     { return "E2B sandbox handle" }
func (*handle) GoString() string   { return "E2B sandbox handle" }

func (p *Provider) guestFor(wire sandboxWire) (guest, error) {
	if wire.Domain != "" && wire.Domain != p.config.SandboxDomain ||
		wire.GuestToken == "" || strings.ContainsAny(wire.GuestToken, "\r\n") {
		return guest{}, codesandbox.ErrUpstream
	}
	endpoint := p.config.GuestURL
	if endpoint == "" {
		endpoint = "https://sandbox." + p.config.SandboxDomain
	}
	client := p.config.GuestClient
	if client == nil {
		var err error
		client, err = nethttp.New(nethttp.Config{BaseURL: endpoint, Timeout: p.config.RequestTimeout,
			MaxResponseBytes: maxFileBytes, RejectRedirects: true})
		if err != nil {
			return guest{}, codesandbox.ErrInput
		}
	}
	return guest{endpoint: endpoint, token: wire.GuestToken, version: wire.GuestVersion, client: client}, nil
}

func (p *Provider) handle(wire sandboxWire) (*handle, error) {
	transport, err := p.guestFor(wire)
	if err != nil {
		return nil, err
	}
	return &handle{provider: p, id: wire.ID, guest: transport}, nil
}

func (h *handle) ID() string { return h.id }

func (h *handle) PreviewURL(port int) (string, error) {
	if port == 0 {
		port = h.provider.config.PreviewPort
	}
	if port < 1 || port > 65535 {
		return "", codesandbox.ErrInput
	}
	return "https://" + strconv.Itoa(port) + "-" + h.id + "." + h.provider.config.SandboxDomain, nil
}

func (h *handle) Sleep(ctx context.Context) error {
	_, err := h.Hibernate(ctx)
	return err
}

func (h *handle) Start(ctx context.Context) error { return h.Wake(ctx) }
func (h *handle) Stop(ctx context.Context) error  { return h.Sleep(ctx) }

func (h *handle) Hibernate(ctx context.Context) (codesandbox.Hibernation, error) {
	h.lifecycle.Lock()
	defer h.lifecycle.Unlock()
	if err := h.provider.waitForCapture(ctx, h.id); err != nil {
		return codesandbox.Hibernation{}, err
	}
	reply, err := h.provider.send(ctx, http.MethodPost, "/sandboxes/"+h.id+"/pause", nil, map[string]bool{"memory": true}, nil)
	result := codesandbox.Hibernation{ProcessesPreserved: true, Mechanism: "pause"}
	if reply.Status == http.StatusConflict {
		current, inspectErr := h.provider.Describe(ctx, h.id)
		if inspectErr != nil || current.Status != codesandbox.Sleeping {
			return codesandbox.Hibernation{}, errors.Join(err, inspectErr)
		}
		result.Detail = "the sandbox was already paused"
		return result, nil
	}
	if err != nil {
		return codesandbox.Hibernation{}, err
	}
	return result, nil
}

func (h *handle) Wake(ctx context.Context) error {
	_, err := h.Resume(ctx)
	return err
}

func (h *handle) Resume(ctx context.Context) (codesandbox.Hibernation, error) {
	h.lifecycle.Lock()
	defer h.lifecycle.Unlock()
	wire, err := h.provider.connect(ctx, h.id)
	if err != nil {
		return codesandbox.Hibernation{}, err
	}
	newGuest, err := h.provider.guestFor(wire)
	if err != nil {
		return codesandbox.Hibernation{}, err
	}
	h.mu.Lock()
	h.guest = newGuest
	h.mu.Unlock()
	return codesandbox.Hibernation{ProcessesPreserved: true, Mechanism: "resume"}, nil
}

func (h *handle) KeepAlive(ctx context.Context, timeout time.Duration) error {
	if !validLifetime(timeout) {
		return codesandbox.ErrInput
	}
	h.lifecycle.Lock()
	defer h.lifecycle.Unlock()
	if err := h.provider.waitForCapture(ctx, h.id); err != nil {
		return err
	}
	_, err := h.provider.send(ctx, http.MethodPost, "/sandboxes/"+h.id+"/timeout", nil, map[string]int{"timeout": seconds(timeout)}, nil)
	return err
}

func (h *handle) connectGuest(ctx context.Context, timeout time.Duration, media string) (vendorwire.Transport, http.Header, error) {
	if err := h.provider.waitForCapture(ctx, h.id); err != nil {
		return vendorwire.Transport{}, nil, err
	}
	h.mu.RLock()
	current := h.guest
	h.mu.RUnlock()
	transport, err := vendorwire.New(current.endpoint, timeout, current.client)
	if err != nil {
		return vendorwire.Transport{}, nil, codesandbox.ErrInput
	}
	header := http.Header{
		"X-Access-Token":   {current.token},
		"E2b-Sandbox-Id":   {h.id},
		"E2b-Sandbox-Port": {envdPort},
	}
	if media != "" {
		header.Set("Content-Type", media)
	}
	return transport, header, nil
}

func (h *handle) guestRequest(ctx context.Context, method, location, media string, query url.Values, body any) (httpclient.Response, error) {
	transport, header, err := h.connectGuest(ctx, h.provider.config.RequestTimeout, media)
	if err != nil {
		return httpclient.Response{}, err
	}
	if strings.HasPrefix(location, "/filesystem.") {
		header.Set("Connect-Protocol-Version", "1")
	}
	return transport.Do(ctx, httpclient.Request{Method: method, URL: location, Query: query, Body: body, Header: header})
}

func pathFailure(err error) error {
	normalized := failure(err)
	if errors.Is(normalized, codesandbox.ErrNotFound) {
		return codesandbox.ErrFileNotFound
	}
	return normalized
}

func (h *handle) ReadFile(ctx context.Context, name string) ([]byte, error) {
	if !validPath(name) || name == "/" {
		return nil, codesandbox.ErrInput
	}
	reply, err := h.guestRequest(ctx, http.MethodGet, "/files", "", url.Values{"path": {name}}, nil)
	if err != nil {
		return nil, pathFailure(err)
	}
	if len(reply.Body) > maxFileBytes {
		return nil, codesandbox.ErrOutput
	}
	return reply.Body, nil
}

func (h *handle) WriteFile(ctx context.Context, name string, data []byte) error {
	if !validPath(name) || name == "/" || len(data) > maxFileBytes {
		return codesandbox.ErrInput
	}
	var payload bytes.Buffer
	form := multipart.NewWriter(&payload)
	file, err := form.CreateFormFile("file", path.Base(name))
	if err != nil {
		return codesandbox.ErrInput
	}
	if _, err := file.Write(data); err != nil {
		return codesandbox.ErrInput
	}
	if err := form.Close(); err != nil {
		return codesandbox.ErrInput
	}
	_, err = h.guestRequest(ctx, http.MethodPost, "/files", form.FormDataContentType(), url.Values{"path": {name}}, payload.Bytes())
	return pathFailure(err)
}

func (h *handle) ReadDir(ctx context.Context, name string) ([]codesandbox.DirEntry, error) {
	if !validPath(name) {
		return nil, codesandbox.ErrInput
	}
	reply, err := h.guestRequest(ctx, http.MethodPost, "/filesystem.Filesystem/ListDir", "application/json", nil,
		map[string]any{"path": name, "depth": 1})
	if err != nil {
		return nil, pathFailure(err)
	}
	var wire struct {
		Entries []struct {
			Name string
			Type json.RawMessage
			Size json.Number
		}
	}
	if json.Unmarshal(reply.Body, &wire) != nil {
		return nil, codesandbox.ErrUpstream
	}
	entries := make([]codesandbox.DirEntry, 0, len(wire.Entries))
	for _, entry := range wire.Entries {
		if entry.Name == "" || strings.ContainsAny(entry.Name, "/\x00") || entry.Name == "." || entry.Name == ".." {
			return nil, codesandbox.ErrUpstream
		}
		size, _ := entry.Size.Int64()
		directory := string(entry.Type) == `"FILE_TYPE_DIRECTORY"` || string(entry.Type) == "2"
		entries = append(entries, codesandbox.DirEntry{Name: entry.Name, Directory: directory, Size: size})
	}
	return entries, nil
}

func (h *handle) DeleteFile(ctx context.Context, name string) error {
	if !validPath(name) || name == "/" {
		return codesandbox.ErrInput
	}
	_, err := h.guestRequest(ctx, http.MethodPost, "/filesystem.Filesystem/Remove", "application/json", nil, map[string]string{"path": name})
	return pathFailure(err)
}
