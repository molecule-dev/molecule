// Package meilisearch implements Molecule full-text indexes on Meilisearch.
package meilisearch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/search/internal/searchwire"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/search"
)

// Config chooses the Meilisearch endpoint, credentials, and index name scope.
type Config struct {
	URL, Prefix string
	APIKey      string `json:"-"`
	// TaskTimeout defaults to 30 seconds. DisableTaskTimeout uses the caller's context.
	TaskTimeout        time.Duration
	DisableTaskTimeout bool
	Client             httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Meilisearch configuration" }
func (c Config) GoString() string { return c.String() }

// Provider implements the Meilisearch async task and search protocols.
type Provider struct {
	client      httpclient.Client
	prefix      string
	taskTimeout time.Duration
}

var _ search.Provider = (*Provider)(nil)

// New constructs an isolated Meilisearch provider.
func New(cfg Config) (*Provider, error) {
	configuredURL := strings.TrimRight(os.Getenv("MEILISEARCH_URL"), "/")
	if configuredURL == "" {
		configuredURL = "http://localhost:7700"
	}
	if cfg.URL == "" && cfg.Client == nil {
		cfg.URL = configuredURL
	}
	if cfg.APIKey == "" && strings.TrimRight(cfg.URL, "/") == configuredURL {
		cfg.APIKey = os.Getenv("MEILISEARCH_API_KEY")
	}
	if cfg.TaskTimeout < 0 || cfg.DisableTaskTimeout && cfg.TaskTimeout != 0 {
		return nil, errors.New("meilisearch: invalid task timeout")
	}
	if cfg.TaskTimeout == 0 && !cfg.DisableTaskTimeout {
		cfg.TaskTimeout = 30 * time.Second
	}
	if cfg.Client == nil {
		header := make(http.Header)
		if cfg.APIKey != "" {
			header.Set("Authorization", "Bearer "+cfg.APIKey)
		}
		client, err := nethttp.New(nethttp.Config{BaseURL: cfg.URL, Header: header,
			MaxResponseBytes: 16 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
		cfg.Client = client
	}
	return &Provider{client: cfg.Client, prefix: cfg.Prefix, taskTimeout: cfg.TaskTimeout}, nil
}

// Ping checks the configured Meilisearch service.
func (p *Provider) Ping(ctx context.Context) error {
	_, err := p.client.Do(ctx, httpclient.Request{URL: "/health"})
	return err
}

func (p *Provider) path(name string) (string, error) {
	uid, err := searchwire.Name(p.prefix, name)
	if err != nil {
		return "", err
	}
	return "/indexes/" + uid, nil
}

type taskFailed struct{ code string }

var taskCode = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

func (e taskFailed) Error() string {
	if !taskCode.MatchString(e.code) {
		return "meilisearch: asynchronous task failed"
	}
	return "meilisearch: asynchronous task failed (" + e.code + ")"
}

func (p *Provider) work(ctx context.Context, request httpclient.Request) error {
	type task struct {
		TaskUID *int64 `json:"taskUid"`
	}
	result, _, err := httpclient.JSON[task](ctx, p.client, request)
	if err != nil {
		return err
	}
	if result.TaskUID == nil || *result.TaskUID < 0 {
		return errors.New("meilisearch: invalid asynchronous task receipt")
	}
	bounded := ctx
	if p.taskTimeout != 0 {
		var cancel context.CancelFunc
		bounded, cancel = context.WithTimeout(ctx, p.taskTimeout)
		defer cancel()
	}
	for {
		status, _, err := httpclient.JSON[struct {
			Status string
			Error  struct{ Code string }
		}](bounded, p.client, httpclient.Request{URL: "/tasks/" + strconv.FormatInt(*result.TaskUID, 10)})
		if err != nil {
			return err
		}
		switch status.Status {
		case "succeeded":
			return nil
		case "failed", "canceled":
			return taskFailed{status.Error.Code}
		case "enqueued", "processing":
			// Poll known in-progress statuses until the task completes.
		default:
			return errors.New("meilisearch: invalid asynchronous task status")
		}
		delay := time.NewTimer(25 * time.Millisecond)
		select {
		case <-bounded.Done():
			delay.Stop()
			return bounded.Err()
		case <-delay.C:
		}
	}
}

func (p *Provider) CreateIndex(ctx context.Context, name string, schema search.Schema) error {
	uid, err := searchwire.Name(p.prefix, name)
	if err != nil {
		return err
	}
	if err = searchwire.Fields(slices.Concat(schema.Searchable, schema.Filterable, schema.Sortable)); err != nil {
		return err
	}
	err = p.work(ctx, httpclient.Request{Method: "POST", URL: "/indexes", Body: map[string]string{"uid": uid, "primaryKey": "id"}})
	var failure taskFailed
	if err != nil && (!errors.As(err, &failure) || failure.code != "index_already_exists") {
		return err
	}
	settings := make(map[string][]string)
	if len(schema.Searchable) > 0 {
		settings["searchableAttributes"] = schema.Searchable
	}
	if len(schema.Filterable) > 0 {
		settings["filterableAttributes"] = schema.Filterable
	}
	if len(schema.Sortable) > 0 {
		settings["sortableAttributes"] = schema.Sortable
	}
	if len(settings) == 0 {
		return nil
	}
	return p.work(ctx, httpclient.Request{Method: "PATCH", URL: "/indexes/" + uid + "/settings", Body: settings})
}

func (p *Provider) DeleteIndex(ctx context.Context, name string) error {
	path, err := p.path(name)
	if err != nil {
		return err
	}
	return p.work(ctx, httpclient.Request{Method: "DELETE", URL: path})
}

func (p *Provider) Index(ctx context.Context, name string, item search.Document) error {
	result, err := p.BulkIndex(ctx, name, []search.Document{item})
	if err != nil {
		return err
	}
	if result.Failed > 0 {
		return errors.New(result.Errors[item.ID])
	}
	return nil
}

func (p *Provider) BulkIndex(ctx context.Context, name string, docs []search.Document) (search.BulkResult, error) {
	result := search.BulkResult{Errors: make(map[string]string)}
	path, err := p.path(name)
	if err != nil || len(docs) == 0 {
		return result, err
	}
	payload := make([]map[string]any, len(docs))
	for i, item := range docs {
		payload[i], err = searchwire.Payload(item)
		if err != nil {
			return result, err
		}
	}
	err = p.work(ctx, httpclient.Request{Method: "POST", URL: path + "/documents", Query: url.Values{"primaryKey": {"id"}}, Body: payload})
	if err != nil {
		var failure taskFailed
		if !errors.As(err, &failure) {
			// A transport or polling failure does not establish whether an
			// accepted asynchronous indexing task succeeded.
			return result, err
		}
		for _, item := range docs {
			result.Errors[item.ID] = failure.Error()
		}
		result.Failed = len(docs)
		return result, nil
	}
	result.Indexed = len(docs)
	return result, nil
}

func (p *Provider) Search(ctx context.Context, name string, query search.Query) (search.Result, error) {
	path, err := p.path(name)
	if err != nil {
		return search.Result{}, err
	}
	page, perPage, offset, err := searchwire.Page(query)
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
	payload := map[string]any{"q": strings.TrimSpace(query.Text), "limit": perPage, "offset": offset, "showRankingScore": true}
	if len(query.Filters) > 0 {
		filters := make([]string, 0, len(query.Filters))
		for _, field := range slices.Sorted(maps.Keys(query.Filters)) {
			literal, err := searchwire.Scalar(query.Filters[field])
			if err != nil {
				return search.Result{}, err
			}
			filters = append(filters, field+" = "+literal)
		}
		payload["filter"] = filters
	}
	if len(sort) > 0 {
		payload["sort"] = sort
	}
	if len(query.Fields) > 0 {
		payload["attributesToSearchOn"] = query.Fields
	}
	if query.Highlight {
		payload["attributesToHighlight"] = []string{"*"}
		payload["highlightPreTag"] = "<em>"
		payload["highlightPostTag"] = "</em>"
	}
	if len(query.Facets) > 0 {
		payload["facets"] = query.Facets
	}
	start := time.Now()
	body, _, err := httpclient.JSON[struct {
		Hits               []map[string]any
		EstimatedTotalHits *int64
		FacetDistribution  map[string]map[string]int64
	}](ctx, p.client, httpclient.Request{Method: "POST", URL: path + "/search", Body: payload})
	if err != nil {
		return search.Result{}, err
	}
	out := search.Result{Page: page, PerPage: perPage, ProcessingTimeMs: time.Since(start).Milliseconds(),
		Hits: make([]search.Hit, 0, len(body.Hits)), Total: int64(len(body.Hits)),
	}
	if body.EstimatedTotalHits != nil {
		out.Total = *body.EstimatedTotalHits
	}
	for _, doc := range body.Hits {
		id, _ := doc["id"].(string)
		if number, ok := doc["id"].(float64); ok {
			// Existing Meilisearch indexes may use numeric primary keys.
			id = strconv.FormatFloat(number, 'f', -1, 64)
		}
		score, _ := doc["_rankingScore"].(float64)
		highlight, _ := doc["_formatted"].(map[string]any)
		for _, key := range []string{"_formatted", "_matchesPosition", "_rankingScore", "_rankingScoreDetails", "_federation"} {
			delete(doc, key)
		}
		hit := search.Hit{ID: id, Score: score, Document: doc}
		if query.Highlight {
			hit.Highlights = make(map[string][]string)
			for field, value := range highlight {
				if text, ok := value.(string); ok && strings.Contains(text, "<em>") {
					hit.Highlights[field] = []string{text}
				}
			}
		}
		out.Hits = append(out.Hits, hit)
	}
	if len(body.FacetDistribution) > 0 {
		out.Facets = make(map[string][]search.Facet)
		for field, facts := range body.FacetDistribution {
			counts := make([]search.Facet, 0, len(facts))
			for _, value := range slices.Sorted(maps.Keys(facts)) {
				counts = append(counts, search.Facet{Value: value, Count: facts[value]})
			}
			out.Facets[field] = counts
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
	if _, _, _, err := searchwire.Page(search.Query{PerPage: options.Limit}); err != nil {
		return nil, err
	}
	if err := searchwire.Fields(options.Fields); err != nil {
		return nil, err
	}
	payload := map[string]any{"q": strings.TrimSpace(text), "limit": options.Limit, "showRankingScore": true}
	if len(options.Fields) > 0 {
		payload["attributesToSearchOn"] = options.Fields
	}
	result, _, err := httpclient.JSON[struct{ Hits []json.RawMessage }](ctx, p.client, httpclient.Request{
		Method: http.MethodPost, URL: path + "/search", Body: payload,
	})
	if err != nil {
		return nil, err
	}
	count := min(len(result.Hits), options.Limit)
	suggestions := make([]search.Suggestion, 0, count)
	for _, hit := range result.Hits[:count] {
		suggestion, err := suggestionFromHit(hit, options.Fields)
		if err != nil {
			return nil, err
		}
		suggestions = append(suggestions, suggestion)
	}
	return suggestions, nil
}

func suggestionFromHit(hit json.RawMessage, fields []string) (search.Suggestion, error) {
	reader := json.NewDecoder(bytes.NewReader(hit))
	start, err := reader.Token()
	if err != nil || start != json.Delim('{') {
		return search.Suggestion{}, errors.New("meilisearch: invalid suggestion hit")
	}
	var suggestion search.Suggestion
	// With no field preference, keep the first textual field in the response.
	priority := max(1, len(fields))
	for reader.More() {
		key, err := reader.Token()
		name, ok := key.(string)
		if err != nil || !ok {
			return search.Suggestion{}, errors.New("meilisearch: invalid suggestion field")
		}
		var value any
		if err := reader.Decode(&value); err != nil {
			return search.Suggestion{}, errors.New("meilisearch: invalid suggestion value")
		}
		if name == "_rankingScore" {
			suggestion.Score, _ = value.(float64)
		}
		if name == "id" || strings.HasPrefix(name, "_") {
			continue
		}
		if text, ok := value.(string); ok {
			rank := 0
			if len(fields) > 0 {
				rank = slices.Index(fields, name)
			}
			if rank >= 0 && rank < priority {
				suggestion.Text, priority = text, rank
			}
		}
	}
	return suggestion, nil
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
	if resp.Status == http.StatusNotFound {
		var body struct{ Code string }
		if json.Unmarshal(resp.Body, &body) == nil && body.Code == "document_not_found" {
			return nil, nil
		}
		if err == nil {
			err = &httpclient.Error{Code: "HTTP_ERROR", Status: resp.Status}
		}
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
	return p.work(ctx, httpclient.Request{Method: "DELETE", URL: path + "/documents/" + url.PathEscape(id)})
}
