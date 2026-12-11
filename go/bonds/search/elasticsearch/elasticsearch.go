// Package elasticsearch implements search over Elasticsearch and OpenSearch REST endpoints.
package elasticsearch

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/search/internal/searchwire"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/utilities/proxyagent"
)

var (
	ErrInput        = errors.New("elasticsearch: invalid request")
	ErrConnectivity = errors.New("elasticsearch: cannot reach configured node")
	ErrUnauthorized = errors.New("elasticsearch: authorization rejected")
	ErrResponse     = errors.New("elasticsearch: request failed")
	ErrWire         = errors.New("elasticsearch: response did not match the search contract")
)

type Config struct {
	Node        string
	APIKey      string
	Username    string
	Password    string
	Timeout     time.Duration
	MaxRetries  *int
	IndexPrefix string
	Client      httpclient.Client
}

type Provider struct {
	base    string
	prefix  string
	auth    string
	timeout time.Duration
	retries int
	client  httpclient.Client
}

var _ search.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Node == "" {
		config.Node = os.Getenv("ELASTICSEARCH_URL")
	}
	if config.Node == "" {
		config.Node = "http://localhost:9200"
	}
	if config.APIKey == "" {
		config.APIKey = os.Getenv("ELASTICSEARCH_API_KEY")
	}
	if config.Username == "" {
		config.Username = os.Getenv("ELASTICSEARCH_USERNAME")
	}
	if config.Password == "" {
		config.Password = os.Getenv("ELASTICSEARCH_PASSWORD")
	}
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	retries := 3
	if config.MaxRetries != nil {
		retries = *config.MaxRetries
	}
	node, err := url.Parse(config.Node)
	if err != nil || node.Hostname() == "" || (node.Scheme != "http" && node.Scheme != "https") || node.User != nil ||
		node.RawQuery != "" || node.Fragment != "" || config.Timeout < time.Millisecond || retries < 0 || retries > 8 {
		return nil, ErrInput
	}
	prefix := config.IndexPrefix
	if prefix != "" {
		prefix += "-"
	}
	if _, err := scopedName(prefix, "fixture"); err != nil {
		return nil, err
	}
	var auth string
	if config.APIKey != "" {
		auth = "ApiKey " + config.APIKey
	} else if config.Username != "" || config.Password != "" {
		if config.Username == "" || config.Password == "" || strings.ContainsRune(config.Username, ':') {
			return nil, ErrInput
		}
		auth = "Basic " + base64.StdEncoding.EncodeToString([]byte(config.Username+":"+config.Password))
	}
	if strings.ContainsAny(auth, "\x00\r\n") {
		return nil, ErrInput
	}
	client := config.Client
	if client == nil {
		transport := proxyagent.New(proxyagent.Config{}).EnvironmentTransport()
		client, err = nethttp.New(nethttp.Config{BaseURL: node.String(), Timeout: config.Timeout, MaxResponseBytes: 32 << 20, RejectRedirects: true, Transport: transport})
		if err != nil {
			return nil, ErrInput
		}
	}
	return &Provider{base: strings.TrimRight(node.String(), "/"), prefix: prefix, auth: auth, timeout: config.Timeout, retries: retries, client: client}, nil
}

func scopedName(prefix, name string) (string, error) {
	result, err := searchwire.Name(prefix, name)
	if err != nil || result != strings.ToLower(result) || strings.HasPrefix(result, "_") || strings.HasPrefix(result, "-") || strings.HasPrefix(result, "+") {
		return "", ErrInput
	}
	return result, nil
}

func (p *Provider) request(ctx context.Context, method, path string, query url.Values, body any, target any, missingOK bool) (int, error) {
	header := http.Header{"Accept": {"application/json"}}
	if p.auth != "" {
		header.Set("Authorization", p.auth)
	}
	if _, ndjson := body.([]byte); ndjson {
		header.Set("Content-Type", "application/x-ndjson")
	}
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	response, err := p.send(ctx, httpclient.Request{Method: method, URL: p.base + path, Query: query, Body: body, Header: header})
	if ctx.Err() != nil {
		return response.Status, ctx.Err()
	}
	switch response.Status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return response.Status, ErrUnauthorized
	case http.StatusNotFound:
		if missingOK {
			return response.Status, nil
		}
	}
	if response.Status == 0 {
		return 0, ErrConnectivity
	}
	if err != nil || response.Status < 200 || response.Status >= 300 {
		return response.Status, fmt.Errorf("%w (status %d)", ErrResponse, response.Status)
	}
	if target != nil && json.Unmarshal(response.Body, target) != nil {
		return response.Status, ErrWire
	}
	return response.Status, nil
}

func (p *Provider) send(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	for attempt := 0; ; attempt++ {
		response, err := p.client.Do(ctx, request)
		if attempt >= p.retries || ctx.Err() != nil || !retryable(response.Status, err) {
			return response, err
		}
		timer := time.NewTimer(time.Duration(50<<attempt) * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return response, ctx.Err()
		case <-timer.C:
		}
	}
}

func retryable(status int, err error) bool {
	if status == http.StatusTooManyRequests || status == http.StatusBadGateway || status == http.StatusServiceUnavailable || status == http.StatusGatewayTimeout {
		return true
	}
	var transport *httpclient.Error
	return status == 0 && errors.As(err, &transport) && slices.Contains([]string{"TRANSPORT", "NETWORK_ERROR", "TIMEOUT", "CONNECT_TIMEOUT"}, transport.Code)
}

func (p *Provider) CreateIndex(ctx context.Context, name string, schema search.Schema) error {
	index, err := scopedName(p.prefix, name)
	if err != nil {
		return err
	}
	if searchwire.Fields(schema.Filterable) != nil || searchwire.Fields(schema.Searchable) != nil || searchwire.Fields(schema.Sortable) != nil {
		return ErrInput
	}
	var body any
	if len(schema.Fields) > 0 {
		mapping := make(map[string]any, len(schema.Fields))
		for field, kind := range schema.Fields {
			if searchwire.Fields([]string{field}) != nil || kind == search.Text && slices.Contains(schema.Filterable, field) {
				return ErrInput
			}
			var wire string
			switch kind {
			case search.Number:
				wire = "double"
			case search.Geo:
				wire = "geo_point"
			case search.Text, search.Keyword, search.Boolean, search.Date:
				wire = string(kind)
			default:
				return ErrInput
			}
			mapping[field] = map[string]string{"type": wire}
		}
		body = map[string]any{"mappings": map[string]any{"properties": mapping}}
	}
	_, err = p.request(ctx, http.MethodPut, "/"+index, nil, body, nil, false)
	return err
}

func (p *Provider) DeleteIndex(ctx context.Context, name string) error {
	index, err := scopedName(p.prefix, name)
	if err != nil {
		return err
	}
	_, err = p.request(ctx, http.MethodDelete, "/"+index, nil, nil, nil, false)
	return err
}

func documentRoute(prefix, name, id string) (string, error) {
	index, err := scopedName(prefix, name)
	if err != nil || searchwire.DocumentID(id) != nil || len(id) > 512 {
		return "", ErrInput
	}
	return "/" + index + "/_doc/" + url.PathEscape(id), nil
}

var waitForRefresh = url.Values{"refresh": {"wait_for"}}

func (p *Provider) Index(ctx context.Context, name string, document search.Document) error {
	address, err := documentRoute(p.prefix, name, document.ID)
	if err != nil || document.Fields == nil {
		return ErrInput
	}
	_, err = p.request(ctx, http.MethodPut, address, waitForRefresh, document.Fields, nil, false)
	return err
}

func (p *Provider) Delete(ctx context.Context, name, id string) error {
	address, err := documentRoute(p.prefix, name, id)
	if err != nil {
		return err
	}
	_, err = p.request(ctx, http.MethodDelete, address, waitForRefresh, nil, nil, false)
	return err
}

func (p *Provider) Get(ctx context.Context, name, id string) (map[string]any, error) {
	address, err := documentRoute(p.prefix, name, id)
	if err != nil {
		return nil, err
	}
	var hit struct {
		Source map[string]any `json:"_source"`
	}
	_, err = p.request(ctx, http.MethodGet, address, nil, nil, &hit, true)
	return hit.Source, err
}

func (p *Provider) BulkIndex(ctx context.Context, name string, documents []search.Document) (search.BulkResult, error) {
	index, err := scopedName(p.prefix, name)
	if err != nil {
		return search.BulkResult{}, err
	}
	result := search.BulkResult{Errors: map[string]string{}}
	seen := make(map[string]bool, len(documents))
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	for _, document := range documents {
		if searchwire.DocumentID(document.ID) != nil || len(document.ID) > 512 || document.Fields == nil || seen[document.ID] {
			return search.BulkResult{}, ErrInput
		}
		seen[document.ID] = true
		if encoder.Encode(map[string]any{"index": map[string]string{"_index": index, "_id": document.ID}}) != nil || encoder.Encode(document.Fields) != nil || body.Len() > 32<<20 {
			return search.BulkResult{}, ErrInput
		}
	}
	if len(documents) == 0 {
		return result, nil
	}
	var reply struct {
		Items []map[string]struct {
			ID     string `json:"_id"`
			Status int
			Error  json.RawMessage
		}
	}
	if _, err := p.request(ctx, http.MethodPost, "/_bulk", waitForRefresh, body.Bytes(), &reply, false); err != nil {
		return search.BulkResult{}, err
	}
	if len(reply.Items) != len(documents) {
		return search.BulkResult{}, ErrWire
	}
	for i, item := range reply.Items {
		row, ok := item["index"]
		if !ok || row.ID != "" && row.ID != documents[i].ID || row.Status < 100 {
			return search.BulkResult{}, ErrWire
		}
		if row.Status >= 200 && row.Status < 300 && len(row.Error) == 0 {
			result.Indexed++
		} else {
			result.Failed++
			result.Errors[documents[i].ID] = bulkReason(row.Error)
		}
	}
	return result, nil
}

func bulkReason(raw json.RawMessage) string {
	var reason string
	if json.Unmarshal(raw, &reason) != nil {
		var issue struct{ Reason string }
		if json.Unmarshal(raw, &issue) == nil {
			reason = issue.Reason
		}
	}
	if strings.TrimSpace(reason) == "" {
		return "Unknown error"
	}
	return reason
}
