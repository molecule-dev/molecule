package typesense

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

// Node is one configured member of a Typesense cluster. Protocol is http or https.
type Node struct {
	Host     string
	Port     int
	Protocol string
}

func (n Node) endpoint() (string, error) {
	host := strings.TrimPrefix(strings.TrimSuffix(n.Host, "]"), "[")
	if host == "" || strings.ContainsAny(host, "/?#@[] \t\r\n") ||
		strings.Contains(host, ":") && net.ParseIP(host) == nil ||
		n.Port < 1 || n.Port > 65535 || (n.Protocol != "http" && n.Protocol != "https") {
		return "", errors.New("typesense: invalid configured node")
	}
	return (&url.URL{Scheme: n.Protocol, Host: net.JoinHostPort(host, strconv.Itoa(n.Port))}).String(), nil
}

type clusterClient struct {
	nodes     []*nethttp.Client
	retries   int
	preferred atomic.Uint32
}

func newCluster(cfg Config) (*clusterClient, error) {
	timeout := cfg.ConnectionTimeout
	if timeout == 0 {
		timeout = 5 * time.Second
	}
	retries := 3
	if cfg.NumRetries != nil {
		retries = *cfg.NumRetries
	}
	if timeout < 0 || retries < 0 {
		return nil, errors.New("typesense: invalid connection timeout or retry count")
	}
	endpoints := []string{cfg.URL}
	if len(cfg.Nodes) > 0 {
		endpoints = make([]string, 0, len(cfg.Nodes))
		for _, node := range cfg.Nodes {
			endpoint, err := node.endpoint()
			if err != nil {
				return nil, err
			}
			endpoints = append(endpoints, endpoint)
		}
	}
	header := make(http.Header)
	if cfg.APIKey != "" {
		header.Set("X-TYPESENSE-API-KEY", cfg.APIKey)
	}
	cluster := &clusterClient{nodes: make([]*nethttp.Client, 0, len(endpoints)), retries: retries}
	for _, endpoint := range endpoints {
		client, err := nethttp.New(nethttp.Config{BaseURL: endpoint, Header: header, Timeout: timeout,
			MaxResponseBytes: 16 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
		cluster.nodes = append(cluster.nodes, client)
	}
	return cluster, nil
}

func (c *clusterClient) Do(ctx context.Context, request httpclient.Request) (httpclient.Response, error) {
	index := int(c.preferred.Load())
	for remaining := c.retries; ; remaining-- {
		result, err := c.nodes[index].Do(ctx, request)
		if err == nil {
			c.preferred.Store(uint32(index))
			return result, nil
		}
		// A failed response cannot establish whether a mutation was already applied.
		read := request.Method == "" || request.Method == http.MethodGet || request.Method == http.MethodHead
		if !read || remaining == 0 || ctx.Err() != nil || !retryable(err) {
			return result, err
		}
		index = (index + 1) % len(c.nodes)
	}
}

func retryable(err error) bool {
	var failure *httpclient.Error
	if !errors.As(err, &failure) {
		return false
	}
	switch failure.Code {
	case "TRANSPORT", "TIMEOUT":
		return true
	case "UPSTREAM_STATUS":
		switch failure.Status {
		case http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		}
	}
	return false
}
