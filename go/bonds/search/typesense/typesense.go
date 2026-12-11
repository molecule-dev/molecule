// Package typesense implements the Molecule full-text search contract.
package typesense

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/search/internal/searchwire"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// Config chooses the Typesense endpoints and their index scope.
type Config struct {
	URL, Prefix string
	Nodes       []Node
	APIKey      string `json:"-"`
	// ConnectionTimeout bounds each request attempt and defaults to five seconds.
	ConnectionTimeout time.Duration
	// NumRetries defaults to three. Set it to a pointer to zero to disable read retries.
	NumRetries *int
	Client     httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Typesense configuration" }
func (c Config) GoString() string { return c.String() }

// Provider implements Typesense collections and ranking.
type Provider struct {
	client httpclient.Client
	prefix string
}

var _ search.Provider = (*Provider)(nil)

// New creates a scoped Typesense client.
func New(cfg Config) (*Provider, error) {
	if len(cfg.Nodes) > 0 && (cfg.URL != "" || cfg.Client != nil) {
		return nil, errors.New("typesense: configure nodes, a URL, or an injected client")
	}
	if cfg.URL == "" && len(cfg.Nodes) == 0 && cfg.Client == nil {
		host, port, protocol := os.Getenv("TYPESENSE_HOST"), os.Getenv("TYPESENSE_PORT"), os.Getenv("TYPESENSE_PROTOCOL")
		if host == "" {
			host = "localhost"
		}
		if port == "" {
			port = "8108"
		}
		if protocol == "" {
			protocol = "http"
		}
		if number, err := strconv.ParseUint(port, 10, 16); err != nil || number == 0 {
			return nil, errors.New("typesense: invalid configured port")
		}
		cfg.URL = (&url.URL{Scheme: protocol, Host: net.JoinHostPort(host, port)}).String()
		if cfg.APIKey == "" {
			cfg.APIKey = os.Getenv("TYPESENSE_API_KEY")
		}
	}
	if cfg.Client == nil {
		client, err := newCluster(cfg)
		if err != nil {
			return nil, err
		}
		cfg.Client = client
	}
	return &Provider{client: cfg.Client, prefix: cfg.Prefix}, nil
}

// Ping checks the configured Typesense endpoint.
func (p *Provider) Ping(ctx context.Context) error {
	_, err := p.client.Do(ctx, httpclient.Request{URL: "/health"})
	return err
}

func (p *Provider) path(name string) (string, error) {
	target, err := searchwire.Name(p.prefix, name)
	if err != nil {
		return "", err
	}
	return "/collections/" + target, nil
}

func (p *Provider) CreateIndex(ctx context.Context, name string, schema search.Schema) error {
	name, err := searchwire.Name(p.prefix, name)
	if err != nil {
		return err
	}
	if err = searchwire.Fields(slices.Concat(slices.Sorted(maps.Keys(schema.Fields)), schema.Filterable, schema.Sortable)); err != nil {
		return err
	}
	type field struct {
		Name     string `json:"name"`
		Type     string `json:"type"`
		Facet    *bool  `json:"facet,omitempty"`
		Sort     *bool  `json:"sort,omitempty"`
		Optional bool   `json:"optional,omitempty"`
	}
	fields := make([]field, 0, len(schema.Fields))
	for _, key := range slices.Sorted(maps.Keys(schema.Fields)) {
		if key == "id" {
			continue
		}
		var native string
		switch schema.Fields[key] {
		case search.Text:
			native = "string*"
			// Typesense cannot infer a searchable string* type for a declared dotted field.
			if strings.ContainsRune(key, '.') {
				native = "string"
			}
		case search.Keyword:
			native = "string"
		case search.Number:
			native = "float"
		case search.Date:
			native = "int64"
		case search.Boolean:
			native = "bool"
		case search.Geo:
			native = "geopoint"
		default:
			return errors.New("typesense: unsupported schema field")
		}
		fields = append(fields, field{Name: key, Type: native, Facet: new(slices.Contains(schema.Filterable, key)),
			Sort: new(slices.Contains(schema.Sortable, key)), Optional: schema.Fields[key] == search.Text})
	}
	if schema.Fields == nil {
		fields = append(fields, field{Name: ".*", Type: "auto"})
	}
	response, err := p.client.Do(ctx, httpclient.Request{Method: "POST", URL: "/collections", Body: map[string]any{
		"name": name, "fields": fields, "enable_nested_fields": true,
	}})
	if response.Status == http.StatusConflict {
		return nil
	}
	return err
}

func (p *Provider) DeleteIndex(ctx context.Context, name string) error {
	path, err := p.path(name)
	if err != nil {
		return err
	}
	_, err = p.client.Do(ctx, httpclient.Request{Method: "DELETE", URL: path})
	return err
}

func (p *Provider) Index(ctx context.Context, name string, item search.Document) error {
	path, err := p.path(name)
	if err != nil {
		return err
	}
	fields, err := searchwire.Payload(item)
	if err != nil {
		return err
	}
	_, err = p.client.Do(ctx, httpclient.Request{Method: "POST", URL: path + "/documents", Query: url.Values{"action": {"upsert"}}, Body: fields})
	return err
}

func (p *Provider) BulkIndex(ctx context.Context, name string, docs []search.Document) (search.BulkResult, error) {
	result := search.BulkResult{Errors: make(map[string]string)}
	if len(docs) == 0 {
		return result, nil
	}
	path, err := p.path(name)
	if err != nil {
		return result, err
	}
	var payload bytes.Buffer
	encoder := json.NewEncoder(&payload)
	for _, item := range docs {
		fields, err := searchwire.Payload(item)
		if err != nil {
			return result, err
		}
		if err = encoder.Encode(fields); err != nil {
			return result, errors.New("typesense: invalid bulk document")
		}
	}
	resp, err := p.client.Do(ctx, httpclient.Request{Method: "POST", URL: path + "/documents/import", Body: payload.String(), Query: url.Values{"action": {"upsert"}}})
	if err != nil {
		return result, err
	}
	decoder := json.NewDecoder(bytes.NewReader(resp.Body))
	for _, item := range docs {
		var status struct {
			Success *bool
		}
		if err = decoder.Decode(&status); err != nil || status.Success == nil {
			return search.BulkResult{}, errors.New("typesense: incomplete bulk confirmation")
		}
		if *status.Success {
			result.Indexed++
		} else {
			result.Failed++
			result.Errors[item.ID] = "Typesense rejected the document."
		}
	}
	if err = decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		return search.BulkResult{}, errors.New("typesense: excess bulk confirmations")
	}
	return result, nil
}

const pageSize = 250

type searchPage struct {
	Found int64
	Hits  []struct {
		Document   map[string]any
		Score      float64 `json:"text_match"`
		Highlights []struct {
			Field   string
			Snippet *string
		}
	}
	Facets []struct {
		Field  string `json:"field_name"`
		Counts []search.Facet
	} `json:"facet_counts"`
}

func (p *Provider) Search(ctx context.Context, name string, query search.Query) (search.Result, error) {
	path, err := p.path(name)
	if err != nil {
		return search.Result{}, err
	}
	page, perPage, offset, err := query.Pagination()
	if err != nil {
		return search.Result{}, err
	}
	if err = searchwire.Fields(slices.Concat(slices.Sorted(maps.Keys(query.Filters)), query.Facets, query.Fields)); err != nil {
		return search.Result{}, err
	}
	sort, err := searchwire.Sort(query.Sort)
	if err != nil {
		return search.Result{}, err
	}
	text := query.Text
	if strings.TrimFunc(text, validation.JavaScriptWhitespace) == "" {
		text = "*"
	}
	queryBy := "*"
	if len(query.Fields) > 0 {
		queryBy = strings.Join(query.Fields, ",")
	}
	parameters := url.Values{"q": {text}, "query_by": {queryBy}}
	if len(sort) > 0 {
		parameters.Set("sort_by", strings.Join(sort, ","))
	}
	var startTag, endTag string
	if query.Highlight {
		marker := rand.Text()
		startTag, endTag = marker+"[", marker+"]"
		parameters.Set("highlight_full_fields", "*")
		parameters.Set("highlight_start_tag", startTag)
		parameters.Set("highlight_end_tag", endTag)
	}
	if len(query.Facets) > 0 {
		parameters.Set("facet_by", strings.Join(query.Facets, ","))
	}
	if len(query.Filters) > 0 {
		filters := make([]string, 0, len(query.Filters))
		for _, field := range slices.Sorted(maps.Keys(query.Filters)) {
			value := query.Filters[field]
			literal, err := searchwire.Scalar(value)
			if err != nil {
				return search.Result{}, err
			}
			if raw, ok := value.(string); ok {
				if strings.ContainsRune(raw, 96) {
					return search.Result{}, errors.New("typesense: filter contains an unsupported delimiter")
				}
				literal = string(rune(96)) + raw + string(rune(96))
			}
			filters = append(filters, field+":="+literal)
		}
		parameters.Set("filter_by", strings.Join(filters, " && "))
	}
	if perPage <= pageSize {
		parameters.Set("page", strconv.Itoa(page))
		parameters.Set("per_page", strconv.Itoa(perPage))
	} else {
		parameters.Set("offset", strconv.Itoa(offset))
		parameters.Set("limit", strconv.Itoa(pageSize))
	}
	start := time.Now()
	request := httpclient.Request{URL: path + "/documents/search", Query: parameters}
	body, _, err := httpclient.JSON[searchPage](ctx, p.client, request)
	if err != nil {
		return search.Result{}, err
	}
	for fetched := pageSize; fetched < perPage && int64(offset+fetched) < body.Found && len(body.Hits) == fetched; fetched += pageSize {
		parameters.Set("offset", strconv.Itoa(offset+fetched))
		parameters.Set("limit", strconv.Itoa(min(pageSize, perPage-fetched)))
		next, _, err := httpclient.JSON[searchPage](ctx, p.client, request)
		if err != nil {
			return search.Result{}, err
		}
		body.Hits = append(body.Hits, next.Hits...)
	}
	out := search.Result{Page: page, PerPage: perPage, Total: body.Found, ProcessingTimeMs: time.Since(start).Milliseconds(),
		Hits: make([]search.Hit, 0, len(body.Hits))}
	escape := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	for _, item := range body.Hits {
		id, _ := item.Document["id"].(string)
		if numericID, ok := item.Document["id"].(float64); ok {
			id = strconv.FormatFloat(numericID, 'f', -1, 64)
		}
		delete(item.Document, "id")
		if item.Document == nil {
			item.Document = map[string]any{}
		}
		hit := search.Hit{ID: id, Score: item.Score, Document: item.Document}
		if query.Highlight {
			for _, highlight := range item.Highlights {
				if highlight.Snippet != nil {
					if hit.Highlights == nil {
						hit.Highlights = make(map[string][]string)
					}
					snippet := strings.ReplaceAll(escape.Replace(*highlight.Snippet), startTag, "<em>")
					hit.Highlights[highlight.Field] = []string{strings.ReplaceAll(snippet, endTag, "</em>")}
				}
			}
		}
		out.Hits = append(out.Hits, hit)
	}
	if len(body.Facets) > 0 {
		out.Facets = make(map[string][]search.Facet, len(body.Facets))
		for _, facet := range body.Facets {
			out.Facets[facet.Field] = facet.Counts
		}
	}
	return out, nil
}

func (p *Provider) Suggest(ctx context.Context, name, text string, options search.SuggestOptions) ([]search.Suggestion, error) {
	path, err := p.path(name)
	if err != nil {
		return nil, err
	}
	if options.Limit == 0 {
		options.Limit = 10
	}
	if options.Limit < 0 {
		return nil, errors.New("typesense: suggestion limit must be nonnegative")
	}
	if err := searchwire.Fields(options.Fields); err != nil {
		return nil, err
	}
	queryBy := "*"
	if options.Fields != nil {
		queryBy = strings.Join(options.Fields, ",")
	}
	params := url.Values{"q": {text}, "query_by": {queryBy}, "per_page": {strconv.Itoa(options.Limit)}, "prefix": {"true"}}
	if options.Fuzzy {
		params.Set("num_typos", "2")
	}
	result, _, err := httpclient.JSON[struct {
		Hits []struct {
			Document json.RawMessage
			Score    float64 `json:"text_match"`
		}
	}](ctx, p.client, httpclient.Request{URL: path + "/documents/search", Query: params})
	if err != nil {
		return nil, err
	}
	suggestions := make([]search.Suggestion, 0, len(result.Hits))
	for _, hit := range result.Hits {
		text, err := firstSuggestionText(hit.Document)
		if err != nil {
			return nil, err
		}
		suggestions = append(suggestions, search.Suggestion{Text: text, Score: hit.Score})
	}
	return suggestions, nil
}

// Typesense searches the requested fields and displays the document's first
// text field in response order, regardless of which field matched.
func firstSuggestionText(document json.RawMessage) (string, error) {
	if len(document) == 0 || bytes.Equal(document, []byte("null")) {
		return "", nil
	}
	decoder := json.NewDecoder(bytes.NewReader(document))
	start, err := decoder.Token()
	if err != nil || start != json.Delim('{') {
		return "", errors.New("typesense: invalid suggestion document")
	}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return "", errors.New("typesense: invalid suggestion field")
		}
		var value any
		if decoder.Decode(&value) != nil {
			return "", errors.New("typesense: invalid suggestion value")
		}
		if text, ok := value.(string); ok && key != "id" {
			return text, nil
		}
	}
	return "", nil
}

func (p *Provider) Get(ctx context.Context, name, id string) (map[string]any, error) {
	if err := searchwire.DocumentID(id); err != nil {
		return nil, err
	}
	path, err := p.path(name)
	if err != nil {
		return nil, err
	}
	doc, resp, err := httpclient.JSON[map[string]any](ctx, p.client, httpclient.Request{URL: path + "/documents/" + url.PathEscape(id)})
	if resp.Status == 404 {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	delete(doc, "id")
	return doc, nil
}

func (p *Provider) Delete(ctx context.Context, name, id string) error {
	if err := searchwire.DocumentID(id); err != nil {
		return err
	}
	path, err := p.path(name)
	if err != nil {
		return err
	}
	_, err = p.client.Do(ctx, httpclient.Request{Method: "DELETE", URL: path + "/documents/" + url.PathEscape(id)})
	return err
}
