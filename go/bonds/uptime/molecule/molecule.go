// Package molecule connects to the Molecule hosted uptime and monitor service.
package molecule

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/uptime"
)

const DefaultServicesURL = "https://api.molecule.dev/api/v1/services"

type Config struct {
	APIKey, ServicesURL string
	Timeout             time.Duration
	Client              httpclient.Client
}

type Provider struct {
	client       httpclient.Client
	key, baseURL string
	timeout      time.Duration
}

type Error struct {
	Status   int
	ErrorKey string
}

func (e *Error) Error() string {
	if e.ErrorKey == "" {
		return fmt.Sprintf("molecule uptime: service request failed (HTTP %d)", e.Status)
	}
	return fmt.Sprintf("molecule uptime: %s (HTTP %d)", e.ErrorKey, e.Status)
}

var stableErrorKey = regexp.MustCompile(`^(?:broker|hostedServices)\.error\.[A-Za-z][A-Za-z0-9.]{0,64}$`)

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("MOLECULE_API_KEY")
	}
	if config.ServicesURL == "" {
		config.ServicesURL = os.Getenv("MOLECULE_SERVICES_URL")
	}
	if config.ServicesURL == "" {
		config.ServicesURL = DefaultServicesURL
	}
	if config.Timeout == 0 {
		config.Timeout = 45 * time.Second
	}
	base := strings.TrimRight(config.ServicesURL, "/")
	target, err := url.Parse(base)
	if err != nil || target.Hostname() == "" || target.User != nil || target.RawQuery != "" ||
		target.ForceQuery || target.Fragment != "" || config.Timeout < 0 {
		return nil, errors.New("molecule uptime: invalid service URL or timeout")
	}
	host := strings.ToLower(target.Hostname())
	ip := net.ParseIP(host)
	private := host == "localhost" || strings.HasSuffix(host, ".docker.internal") ||
		ip != nil && (ip.IsLoopback() || ip.To4() != nil && ip.IsPrivate())
	if target.Scheme != "https" && !(target.Scheme == "http" && private) {
		return nil, errors.New("molecule uptime: service URL requires HTTPS outside a private network")
	}
	client := config.Client
	if client == nil {
		client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: config.Timeout, MaxResponseBytes: 2 << 20})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{client: client, key: config.APIKey, baseURL: base, timeout: config.Timeout}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Probe(ctx context.Context, spec uptime.Spec) (uptime.Result, error) {
	normalized, err := uptime.Normalize(spec)
	if err != nil {
		return uptime.Result{}, invalidInput()
	}
	result, err := request[uptime.Result](ctx, p, "/uptime/probe", normalized)
	if err != nil {
		return uptime.Result{}, err
	}
	switch result.Status {
	case uptime.Operational, uptime.Degraded, uptime.Down:
	default:
		return uptime.Result{}, upstreamError()
	}
	if result.CheckedAt == "" {
		return uptime.Result{}, upstreamError()
	}
	return result, nil
}

type PushSubscription struct {
	Endpoint string `json:"endpoint"`
	Keys     struct {
		P256DH string `json:"p256dh"`
		Auth   string `json:"auth"`
	} `json:"keys"`
}

type ScheduleInput struct {
	uptime.Spec
	ID              string
	IntervalSeconds int
	AlertPush       *PushSubscription
	ClearAlert      bool
	Paused          *bool
}

type Monitor struct {
	ID               string         `json:"id"`
	URL              string         `json:"url"`
	Spec             uptime.Spec    `json:"spec"`
	IntervalSeconds  int            `json:"intervalSeconds"`
	Alerting         bool           `json:"alerting"`
	Paused           bool           `json:"paused"`
	LastStatus       *uptime.Status `json:"lastStatus"`
	LastCheckedAt    *string        `json:"lastCheckedAt"`
	NextRunAt        string         `json:"nextRunAt"`
	ConsecutiveFails int            `json:"consecutiveFails"`
	LastAlertAt      *string        `json:"lastAlertAt"`
	CreatedAt        string         `json:"createdAt"`
}

type Check struct {
	CheckedAt  string        `json:"checkedAt"`
	Status     uptime.Status `json:"status"`
	LatencyMS  *int          `json:"latencyMs"`
	HTTPStatus *int          `json:"httpStatus"`
	Message    *string       `json:"message"`
}

type Summary struct {
	Total         int      `json:"total"`
	Operational   int      `json:"operational"`
	Degraded      int      `json:"degraded"`
	Down          int      `json:"down"`
	UptimePercent *float64 `json:"uptimePercent"`
}

type History struct {
	Monitor Monitor `json:"monitor"`
	Checks  []Check `json:"checks"`
	Summary Summary `json:"summary"`
}

type Removal struct {
	Removed bool   `json:"removed"`
	ID      string `json:"id"`
}

func (p *Provider) ScheduleMonitor(ctx context.Context, input ScheduleInput) (Monitor, error) {
	normalized, err := uptime.Normalize(input.Spec)
	if err != nil || input.IntervalSeconds < 60 || input.IntervalSeconds > 86_400 || input.ClearAlert && input.AlertPush != nil {
		return Monitor{}, invalidInput()
	}
	body := struct {
		uptime.NormalizedSpec
		ID              string             `json:"id,omitempty"`
		IntervalSeconds int                `json:"intervalSeconds"`
		AlertPush       **PushSubscription `json:"alertPush,omitempty"`
		Paused          *bool              `json:"paused,omitempty"`
	}{NormalizedSpec: normalized, ID: input.ID, IntervalSeconds: input.IntervalSeconds, Paused: input.Paused}
	if input.AlertPush != nil || input.ClearAlert {
		body.AlertPush = &input.AlertPush
	}
	result, err := request[struct {
		Monitor Monitor `json:"monitor"`
	}](ctx, p, "/uptime/schedule", body)
	if err != nil {
		return Monitor{}, err
	}
	if result.Monitor.ID == "" {
		return Monitor{}, upstreamError()
	}
	return result.Monitor, nil
}

func (p *Provider) ListMonitors(ctx context.Context) ([]Monitor, error) {
	result, err := request[struct {
		Monitors []Monitor `json:"monitors"`
	}](ctx, p, "/uptime/monitors", struct{}{})
	if err != nil {
		return nil, err
	}
	if result.Monitors == nil {
		result.Monitors = []Monitor{}
	}
	return result.Monitors, nil
}

func (p *Provider) MonitorHistory(ctx context.Context, id string, limit int) (History, error) {
	if limit == 0 {
		limit = 100
	}
	if id == "" || limit < 1 || limit > 500 {
		return History{}, invalidInput()
	}
	return request[History](ctx, p, "/uptime/history", struct {
		MonitorID string `json:"monitorId"`
		Limit     int    `json:"limit"`
	}{id, limit})
}

func (p *Provider) RemoveMonitor(ctx context.Context, id string) (Removal, error) {
	if id == "" {
		return Removal{}, invalidInput()
	}
	return request[Removal](ctx, p, "/uptime/remove", struct {
		ID string `json:"id"`
	}{id})
}

func request[T any](ctx context.Context, provider *Provider, path string, body any) (T, error) {
	var zero T
	if provider.key == "" {
		return zero, &Error{Status: http.StatusUnauthorized, ErrorKey: "hostedServices.error.tokenInvalid"}
	}
	out, response, err := httpclient.JSON[T](ctx, provider.client, httpclient.Request{
		URL: provider.baseURL + path, Method: http.MethodPost, Body: body, Timeout: provider.timeout,
		Header: http.Header{"Authorization": {"Bearer " + provider.key}, "Accept": {"application/json"}},
	})
	if ctx.Err() != nil {
		return zero, ctx.Err()
	}
	if response.Status >= 300 || response.Status > 0 && response.Status < 200 {
		var rejected struct {
			Key string `json:"errorKey"`
		}
		_ = json.Unmarshal(response.Body, &rejected)
		if !stableErrorKey.MatchString(rejected.Key) {
			rejected.Key = ""
		}
		return zero, &Error{Status: response.Status, ErrorKey: rejected.Key}
	}
	if err != nil || response.Status == 0 {
		return zero, upstreamError()
	}
	return out, nil
}

func invalidInput() error {
	return &Error{Status: http.StatusBadRequest, ErrorKey: "hostedServices.error.invalidInput"}
}

func upstreamError() error {
	return &Error{Status: http.StatusBadGateway, ErrorKey: "hostedServices.error.upstreamFailed"}
}

var _ uptime.Provider = (*Provider)(nil)
