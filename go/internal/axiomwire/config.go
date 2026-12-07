// Package axiomwire implements batched Axiom ingestion shared by its Go bonds.
package axiomwire

import (
	"errors"
	"net/url"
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
	Timeout, FlushInterval        time.Duration
	RetryDelay                    time.Duration
	MaxBatchEvents, MaxBatchBytes int
	MaxQueueEvents, MaxQueueBytes int
	MaxRetries                    *int
	Client                        httpclient.Client
}

// New creates a bounded NDJSON queue or returns nil when ingest is disabled.
func New(config Config) (*Ingester, error) {
	if config.Token == "" || config.Dataset == "" {
		return nil, nil
	}
	if config.Dataset == "." || config.Dataset == ".." {
		return nil, errors.New("axiom: invalid dataset")
	}
	base := config.Endpoint
	if base == "" {
		base = "https://api.axiom.co"
	}
	dataset := url.PathEscape(config.Dataset)
	path := "/v1/datasets/" + dataset + "/ingest"
	if config.EdgeURL != "" {
		base, path = config.EdgeURL, "/v1/ingest/"+dataset
	}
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
