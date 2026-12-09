// Package chroma integrates Chroma's vector collection API.
package chroma

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

// Config defines the server and namespace of collections.
type Config struct {
	URL           string `json:"-"`
	APIKey        string `json:"-"`
	Tenant        string
	Database      string
	Prefix        string
	DefaultMetric vectorstore.Metric
	Client        httpclient.Client
}

func (Config) String() string     { return "Chroma vector store configuration" }
func (c Config) GoString() string { return c.String() }

// Provider implements a scoped collection namespace over Chroma v2.
type Provider struct {
	client       httpclient.Client
	base, prefix string
	metric       vectorstore.Metric
}

var _ vectorstore.Provider = (*Provider)(nil)

// New constructs a provider. With no explicit URL or client, CHROMA_URL and
// CHROMA_API_KEY configure the same endpoint. The default is the local server.
func New(cfg Config) (*Provider, error) {
	if cfg.Tenant == "" {
		cfg.Tenant = "default_tenant"
	}
	if cfg.Database == "" {
		cfg.Database = "default_database"
	}
	if cfg.Prefix == "" {
		cfg.Prefix = "mol_"
	}
	if cfg.DefaultMetric == "" {
		cfg.DefaultMetric = vectorstore.Cosine
	}
	if _, err := space(cfg.DefaultMetric); err != nil {
		return nil, err
	}
	if cfg.Client == nil {
		if cfg.URL == "" {
			cfg.URL = os.Getenv("CHROMA_URL")
			if cfg.APIKey == "" {
				cfg.APIKey = os.Getenv("CHROMA_API_KEY")
			}
		}
		if cfg.URL == "" {
			cfg.URL = "http://localhost:8000"
		}
		header := make(http.Header)
		if cfg.APIKey != "" {
			endpoint, err := url.Parse(cfg.URL)
			if err != nil || !trustedTokenEndpoint(endpoint) {
				return nil, errors.New("chroma: credentials require HTTPS or a loopback endpoint")
			}
			header.Set("Authorization", "Bearer "+cfg.APIKey)
		}
		client, err := nethttp.New(nethttp.Config{BaseURL: cfg.URL, Header: header, MaxResponseBytes: 16 << 20})
		if err != nil {
			return nil, err
		}
		cfg.Client = client
	}
	base := "/api/v2/tenants/" + url.PathEscape(cfg.Tenant) + "/databases/" + url.PathEscape(cfg.Database) + "/collections"
	return &Provider{client: cfg.Client, base: base, prefix: cfg.Prefix, metric: cfg.DefaultMetric}, nil
}

func trustedTokenEndpoint(endpoint *url.URL) bool {
	if endpoint.Scheme == "https" {
		return true
	}
	host := endpoint.Hostname()
	return endpoint.Scheme == "http" && (strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback())
}

// Name identifies this provider.
func (*Provider) Name() string { return "chroma" }

// Ping queries Chroma's real HTTP heartbeat endpoint.
func (p *Provider) Ping(ctx context.Context) error {
	_, err := p.client.Do(ctx, httpclient.Request{URL: "/api/v2/heartbeat"})
	return err
}

var collectionName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{1,510}[A-Za-z0-9]$`)

type collection struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Metadata struct {
		Dimension int                `json:"_mol_dimension"`
		Metric    vectorstore.Metric `json:"_mol_metric"`
	} `json:"metadata"`
}

func (p *Provider) name(name string) (string, error) {
	target := p.prefix + name
	if name == "" || !collectionName.MatchString(target) || strings.Contains(target, "..") {
		return "", errors.New("chroma: invalid collection name")
	}
	return target, nil
}

func (p *Provider) collection(ctx context.Context, name string) (collection, error) {
	target, err := p.name(name)
	if err != nil {
		return collection{}, err
	}
	result, response, err := httpclient.JSON[collection](ctx, p.client, httpclient.Request{URL: p.base + "/" + url.PathEscape(target)})
	if response.Status == 404 {
		return collection{}, vectorstore.ErrMissingCollection
	}
	if err != nil {
		return collection{}, err
	}
	if result.Name != target || result.ID == "" || result.Metadata.Dimension < 1 {
		return collection{}, errors.New("chroma: collection ownership or dimension could not be verified")
	}
	if result.Metadata.Metric == "" {
		result.Metadata.Metric = p.metric
	}
	if _, err := space(result.Metadata.Metric); err != nil {
		return collection{}, err
	}
	return result, nil
}

func space(metric vectorstore.Metric) (string, error) {
	switch metric {
	case vectorstore.Cosine:
		return "cosine", nil
	case vectorstore.Euclidean:
		return "l2", nil
	case vectorstore.InnerProduct:
		return "ip", nil
	default:
		return "", errors.New("chroma: unsupported distance metric")
	}
}

// Create is idempotent at the same dimension and rejects dimension conflicts.
func (p *Provider) Create(ctx context.Context, input vectorstore.Collection) error {
	name, err := p.name(input.Name)
	if err != nil {
		return err
	}
	if input.Dimension <= 0 {
		return vectorstore.ErrDimension
	}
	metric := input.Metric
	if metric == "" {
		metric = p.metric
	}
	distance, err := space(metric)
	if err != nil {
		return err
	}
	request := map[string]any{
		"name": name, "get_or_create": true,
		"metadata":      map[string]any{"_mol_dimension": input.Dimension, "_mol_metric": metric, "hnsw:space": distance},
		"configuration": map[string]any{"hnsw": map[string]any{"space": distance}},
	}
	result, _, err := httpclient.JSON[collection](ctx, p.client, httpclient.Request{Method: "POST", URL: p.base, Body: request})
	if err != nil {
		return err
	}
	if result.Name != name || result.ID == "" {
		return errors.New("chroma: unexpected collection response")
	}
	if result.Metadata.Dimension != input.Dimension {
		return vectorstore.ErrDimension
	}
	return nil
}

func (p *Provider) DeleteCollection(ctx context.Context, name string) error {
	target, err := p.name(name)
	if err != nil {
		return err
	}
	_, err = p.client.Do(ctx, httpclient.Request{Method: "DELETE", URL: p.base + "/" + url.PathEscape(target)})
	return err
}

func (p *Provider) Collections(ctx context.Context) ([]string, error) {
	result := make([]string, 0)
	const pageSize = 100
	for offset := 0; ; offset += pageSize {
		page, _, err := httpclient.JSON[[]collection](ctx, p.client, httpclient.Request{
			URL: p.base, Query: url.Values{"limit": {strconv.Itoa(pageSize)}, "offset": {strconv.Itoa(offset)}},
		})
		if err != nil {
			return nil, err
		}
		for _, item := range page {
			if name, ok := strings.CutPrefix(item.Name, p.prefix); ok && name != "" {
				result = append(result, name)
			}
		}
		if len(page) < pageSize {
			break
		}
	}
	slices.Sort(result)
	return result, nil
}

func (p *Provider) command(ctx context.Context, target collection, command string, body any) (httpclient.Response, error) {
	return p.client.Do(ctx, httpclient.Request{Method: "POST", URL: p.base + "/" + url.PathEscape(target.ID) + "/" + command, Body: body})
}

func (p *Provider) Upsert(ctx context.Context, name string, items []vectorstore.Record) error {
	if len(items) == 0 {
		return nil
	}
	target, err := p.collection(ctx, name)
	if err != nil {
		return err
	}
	ids := make([]string, len(items))
	embeddings := make([][]float64, len(items))
	metadata := make([]map[string]any, len(items))
	for i, item := range items {
		if item.ID == "" {
			return errors.New("chroma: vector record ID is required")
		}
		if err = vectorstore.Validate(item.Embedding, target.Metadata.Dimension); err != nil {
			return err
		}
		ids[i], embeddings[i] = item.ID, item.Embedding
		meta := map[string]any{}
		for field, value := range item.Metadata {
			if field == "_content" {
				continue
			}
			switch value.(type) {
			case string, bool, int, int32, int64, float32, float64, json.Number:
				meta[field] = value
			}
		}
		if item.Content != nil {
			meta["_content"] = *item.Content
		}
		if len(meta) > 0 {
			metadata[i] = meta
		}
	}
	_, err = p.command(ctx, target, "upsert", map[string]any{"ids": ids, "embeddings": embeddings, "metadatas": metadata})
	return err
}

func filters(raw []vectorstore.Filter) (any, error) {
	names := map[string]string{"eq": "$eq", "ne": "$ne", "gt": "$gt", "gte": "$gte", "lt": "$lt", "lte": "$lte", "in": "$in"}
	conditions := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		operator, ok := names[item.Operator]
		if !ok || item.Field == "" || strings.HasPrefix(item.Field, "$") {
			return nil, vectorstore.ErrInvalidFilter
		}
		conditions = append(conditions, map[string]any{item.Field: map[string]any{operator: item.Value}})
	}
	switch len(conditions) {
	case 0:
		return nil, nil
	case 1:
		return conditions[0], nil
	default:
		return map[string]any{"$and": conditions}, nil
	}
}

func (p *Provider) Query(ctx context.Context, input vectorstore.Query) ([]vectorstore.Result, error) {
	target, err := p.collection(ctx, input.Collection)
	if err != nil {
		return nil, err
	}
	if err = vectorstore.Validate(input.Embedding, target.Metadata.Dimension); err != nil {
		return nil, err
	}
	count := input.TopK
	if count == 0 {
		if input.TopKSet {
			return []vectorstore.Result{}, nil
		}
		count = 10
	}
	if count < 1 || count > 1000 {
		return nil, errors.New("chroma: invalid top K")
	}
	request := map[string]any{
		"query_embeddings": [][]float64{input.Embedding}, "n_results": count,
		"include": []string{"embeddings", "metadatas", "distances"},
	}
	where, err := filters(input.Filters)
	if err != nil {
		return nil, err
	}
	if where != nil {
		request["where"] = where
	}
	response, err := p.command(ctx, target, "query", request)
	if err != nil {
		return nil, err
	}
	var body struct {
		IDs        [][]string
		Embeddings [][][]float64
		Metadatas  [][]map[string]any
		Distances  [][]*float64
	}
	if err = json.Unmarshal(response.Body, &body); err != nil {
		return nil, errors.New("chroma: invalid query response")
	}
	result := make([]vectorstore.Result, 0)
	if len(body.IDs) == 0 {
		return result, nil
	}
	for i, id := range body.IDs[0] {
		distance := element(element(body.Distances, 0), i)
		if distance == nil {
			continue
		}
		score := normalize(*distance, target.Metadata.Metric)
		if input.MinScore != nil && score < *input.MinScore {
			continue
		}
		record := buildRecord(id, element(element(body.Embeddings, 0), i), element(element(body.Metadatas, 0), i))
		result = append(result, vectorstore.Result{Record: record, Score: score})
	}
	return result, nil
}

func (p *Provider) Fetch(ctx context.Context, name string, ids []string) ([]vectorstore.Record, error) {
	result := make([]vectorstore.Record, 0)
	if len(ids) == 0 {
		return result, nil
	}
	target, err := p.collection(ctx, name)
	if err != nil {
		return nil, err
	}
	response, err := p.command(ctx, target, "get", map[string]any{"ids": ids, "include": []string{"embeddings", "metadatas"}})
	if err != nil {
		return nil, err
	}
	var body struct {
		IDs        []string
		Embeddings [][]float64
		Metadatas  []map[string]any
	}
	if err = json.Unmarshal(response.Body, &body); err != nil {
		return nil, errors.New("chroma: invalid fetch response")
	}
	for i, id := range body.IDs {
		result = append(result, buildRecord(id, element(body.Embeddings, i), element(body.Metadatas, i)))
	}
	return result, nil
}

func (p *Provider) Delete(ctx context.Context, name string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	target, err := p.collection(ctx, name)
	if err != nil {
		return err
	}
	_, err = p.command(ctx, target, "delete", map[string]any{"ids": ids})
	return err
}

func element[T any](items []T, index int) (value T) {
	if index < len(items) {
		return items[index]
	}
	return value
}

func buildRecord(id string, embedding []float64, meta map[string]any) vectorstore.Record {
	var content *string
	if text, ok := meta["_content"].(string); ok {
		content = &text
	}
	delete(meta, "_content")
	if embedding == nil {
		embedding = []float64{}
	}
	return vectorstore.Record{ID: id, Embedding: embedding, Metadata: meta, Content: content}
}

func normalize(distance float64, metric vectorstore.Metric) float64 {
	switch metric {
	case vectorstore.Euclidean:
		return 1 / (1 + distance)
	case vectorstore.InnerProduct:
		return -distance
	default:
		return 1 - distance
	}
}
