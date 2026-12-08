// Package axiomwire implements batched Axiom ingestion shared by its Go bonds.
package axiomwire

import (
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	Token, Dataset, Organization  string
	Endpoint, EdgeURL             string
	Service, Environment          string
	Region, Version               string
	Stamp                         analytics.Properties
	BeforeSend                    func(analytics.Properties) analytics.Properties
	Warn                          func(message string, detail map[string]any)
	Timeout, FlushInterval        time.Duration
	RetryDelay                    time.Duration
	MaxBatchEvents, MaxBatchBytes int
	MaxQueueEvents, MaxQueueBytes int
	MaxRetries                    *int
	Client                        httpclient.Client
}

func (Config) String() string { return "Axiom ingest configuration" }

func (c Config) GoString() string { return c.String() }

const DefaultAPIURL = "https://api.axiom.co"

var pathEscape = strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")

func ingestTarget(dataset, base, edge string) (string, string) {
	if base == "" {
		base = DefaultAPIURL
	}
	dataset = pathEscape.Replace(url.QueryEscape(dataset))
	if edge = strings.TrimRight(strings.TrimSpace(edge), "/"); edge != "" {
		return edge, "/v1/ingest/" + dataset
	}
	return strings.TrimRight(strings.TrimSpace(base), "/"), "/v1/datasets/" + dataset + "/ingest"
}

func IngestURL(dataset, edge string) string {
	base, path := ingestTarget(dataset, "", edge)
	return base + path
}

// New creates a bounded NDJSON queue or returns nil when ingest is disabled.
func New(config Config) (*Ingester, error) {
	if config.Token == "" || config.Dataset == "" {
		return nil, nil
	}
	if config.Dataset == "." || config.Dataset == ".." {
		return nil, errors.New("axiom: invalid dataset")
	}
	base, path := ingestTarget(config.Dataset, config.Endpoint, config.EdgeURL)
	transport, err := vendorwire.New(base, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return newIngester(config, transport, path)
}

func add(value analytics.Properties, key, field string) {
	if field != "" {
		value[key] = field
	}
}
