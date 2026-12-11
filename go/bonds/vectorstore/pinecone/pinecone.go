// Package pinecone implements serverless Pinecone collections through its HTTP API.
package pinecone

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

const apiVersion = "2026-04"

var (
	indexNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,43}[a-z0-9]$`)
	regionPattern    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,48}$`)
	ErrNotReady      = errors.New("pinecone: index did not become ready")
)

type Config struct {
	APIKey, APIURL   string
	Cloud, Region    string
	IndexPrefix      string
	DefaultMetric    vectorstore.Metric
	WaitUntilReady   *bool
	ReadinessTimeout time.Duration
	PollInterval     time.Duration
	Transport        http.RoundTripper
}

type Provider struct {
	control httpclient.Client
	base    *url.URL
	config  Config
	header  http.Header
	wait    bool
}

type indexDescriptor struct {
	Name      string `json:"name"`
	Host      string `json:"host"`
	Dimension int    `json:"dimension"`
	Metric    string `json:"metric"`
	Status    struct {
		State string `json:"state"`
		Ready bool   `json:"ready"`
	} `json:"status"`
}

var _ vectorstore.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("PINECONE_API_KEY")
	}
	if config.APIKey == "" || strings.TrimSpace(config.APIKey) != config.APIKey || strings.ContainsAny(config.APIKey, "\r\n") {
		return nil, errors.New("pinecone: a valid API key is required")
	}
	if config.APIURL == "" {
		config.APIURL = "https://api.pinecone.io"
	}
	base, err := url.Parse(config.APIURL)
	if err != nil || !usableHost(base) {
		return nil, errors.New("pinecone: API origin must use HTTPS or loopback HTTP")
	}
	if config.Cloud == "" {
		config.Cloud = "aws"
	}
	if config.Region == "" {
		config.Region = "us-east-1"
	}
	if config.IndexPrefix == "" {
		config.IndexPrefix = "mol-"
	}
	if config.DefaultMetric == "" {
		config.DefaultMetric = vectorstore.Cosine
	}
	if config.PollInterval == 0 {
		config.PollInterval = time.Second
	}
	if config.ReadinessTimeout == 0 {
		config.ReadinessTimeout = 2 * time.Minute
	}
	if (config.Cloud != "aws" && config.Cloud != "gcp" && config.Cloud != "azure") || !regionPattern.MatchString(config.Region) ||
		!indexNamePattern.MatchString(config.IndexPrefix+"x") || config.PollInterval < 0 || config.ReadinessTimeout < 0 {
		return nil, errors.New("pinecone: invalid serverless configuration")
	}
	if _, err := pineconeMetric(config.DefaultMetric); err != nil {
		return nil, err
	}
	header := make(http.Header)
	header.Set("Api-Key", config.APIKey)
	header.Set("X-Pinecone-Api-Version", apiVersion)
	client, err := newClient(base.String(), config.Transport, header)
	if err != nil {
		return nil, err
	}
	config.APIKey = ""
	return &Provider{control: client, base: base, config: config, header: header, wait: config.WaitUntilReady == nil || *config.WaitUntilReady}, nil
}

func (*Provider) Name() string { return "pinecone" }

func newClient(base string, transport http.RoundTripper, header http.Header) (httpclient.Client, error) {
	return nethttp.New(nethttp.Config{BaseURL: base, Transport: transport, Header: header, RejectRedirects: true, MaxResponseBytes: 32 << 20})
}

func usableHost(origin *url.URL) bool {
	return origin != nil && origin.User == nil && origin.Hostname() != "" && origin.RawQuery == "" && origin.Fragment == "" &&
		(origin.Path == "" || origin.Path == "/") && (origin.Scheme == "https" || origin.Scheme == "http" && isLoopback(origin.Hostname()))
}

func isLoopback(host string) bool {
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func (p *Provider) indexName(name string) (string, error) {
	full := p.config.IndexPrefix + name
	if name == "" || !indexNamePattern.MatchString(full) {
		return "", errors.New("pinecone: invalid collection name")
	}
	return full, nil
}

func pineconeMetric(metric vectorstore.Metric) (string, error) {
	switch metric {
	case vectorstore.Cosine, vectorstore.Euclidean:
		return string(metric), nil
	case vectorstore.InnerProduct:
		return "dotproduct", nil
	default:
		return "", errors.New("pinecone: unsupported distance metric")
	}
}

func describe(ctx context.Context, client httpclient.Client, name string) (indexDescriptor, error) {
	result, response, err := httpclient.JSON[indexDescriptor](ctx, client, httpclient.Request{URL: "/indexes/" + name})
	if response.Status == http.StatusNotFound {
		return indexDescriptor{}, vectorstore.ErrMissingCollection
	}
	if err != nil {
		return indexDescriptor{}, err
	}
	if result.Name != name || result.Dimension <= 0 || (result.Metric != "cosine" && result.Metric != "euclidean" && result.Metric != "dotproduct") {
		return indexDescriptor{}, errors.New("pinecone: unexpected index descriptor")
	}
	return result, nil
}

func (p *Provider) Create(ctx context.Context, collection vectorstore.Collection) error {
	name, err := p.indexName(collection.Name)
	if err != nil {
		return err
	}
	if collection.Dimension <= 0 || collection.Dimension > 20000 {
		return vectorstore.ErrDimension
	}
	metric := collection.Metric
	if metric == "" {
		metric = p.config.DefaultMetric
	}
	value, err := pineconeMetric(metric)
	if err != nil {
		return err
	}
	request := map[string]any{
		"name": name, "dimension": collection.Dimension, "metric": value,
		"spec": map[string]any{"serverless": map[string]string{"cloud": p.config.Cloud, "region": p.config.Region}},
	}
	response, _, err := httpclient.JSON[indexDescriptor](ctx, p.control, httpclient.Request{URL: "/indexes", Method: http.MethodPost, Body: request})
	if err != nil || !p.wait {
		return err
	}
	if response.Status.Ready && matchingIndex(response, name, collection.Dimension, value) {
		return nil
	}
	wait, cancel := context.WithTimeout(ctx, p.config.ReadinessTimeout)
	defer cancel()
	ticker := time.NewTicker(p.config.PollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-wait.Done():
			return errors.Join(ErrNotReady, wait.Err())
		case <-ticker.C:
			result, err := describe(wait, p.control, name)
			if errors.Is(err, vectorstore.ErrMissingCollection) {
				continue
			}
			if err != nil {
				if wait.Err() != nil {
					return errors.Join(ErrNotReady, wait.Err())
				}
				return err
			}
			if !matchingIndex(result, name, collection.Dimension, value) {
				return errors.New("pinecone: index configuration changed during creation")
			}
			if result.Status.Ready {
				return nil
			}
			if result.Status.State == "InitializationFailed" || result.Status.State == "Terminating" {
				return ErrNotReady
			}
		}
	}
}

func matchingIndex(actual indexDescriptor, name string, dimension int, metric string) bool {
	return actual.Name == name && actual.Dimension == dimension && actual.Metric == metric
}

func (p *Provider) DeleteCollection(ctx context.Context, collection string) error {
	name, err := p.indexName(collection)
	if err != nil {
		return err
	}
	response, err := p.control.Do(ctx, httpclient.Request{URL: "/indexes/" + name, Method: http.MethodDelete})
	if response.Status == http.StatusNotFound {
		return vectorstore.ErrMissingCollection
	}
	return err
}

func (p *Provider) Collections(ctx context.Context) ([]string, error) {
	response, _, err := httpclient.JSON[struct {
		Indexes []indexDescriptor `json:"indexes"`
	}](ctx, p.control, httpclient.Request{URL: "/indexes"})
	if err != nil {
		return nil, err
	}
	result := make([]string, 0)
	for _, index := range response.Indexes {
		if name, ok := strings.CutPrefix(index.Name, p.config.IndexPrefix); ok && name != "" && indexNamePattern.MatchString(index.Name) {
			result = append(result, name)
		}
	}
	slices.Sort(result)
	return slices.Compact(result), nil
}

func (p *Provider) dataIndex(ctx context.Context, collection string) (indexDescriptor, httpclient.Client, error) {
	name, err := p.indexName(collection)
	if err != nil {
		return indexDescriptor{}, nil, err
	}
	index, err := describe(ctx, p.control, name)
	if err != nil {
		return indexDescriptor{}, nil, err
	}
	endpoint := index.Host
	if !strings.Contains(endpoint, "://") {
		endpoint = "https://" + endpoint
	}
	origin, err := url.Parse(endpoint)
	if err != nil || !usableHost(origin) {
		return indexDescriptor{}, nil, errors.New("pinecone: invalid data endpoint")
	}
	host := strings.ToLower(origin.Hostname())
	vendor := origin.Scheme == "https" && (host == "pinecone.io" || strings.HasSuffix(host, ".pinecone.io")) && (origin.Port() == "" || origin.Port() == "443")
	if !vendor && !(origin.Scheme == p.base.Scheme && strings.EqualFold(origin.Host, p.base.Host)) {
		return indexDescriptor{}, nil, errors.New("pinecone: untrusted data endpoint")
	}
	client, err := newClient(origin.String(), p.config.Transport, p.header)
	return index, client, err
}
