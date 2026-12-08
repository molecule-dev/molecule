// Package molecule connects to the Molecule hosted uptime and monitor service.
package molecule

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/internal/moleculewire"
)

const DefaultServicesURL = moleculewire.DefaultServicesURL

const (
	MinIntervalSeconds = 60
	MaxIntervalSeconds = 86_400
	MaxHistoryLimit    = 500
)

type Config = moleculewire.Config
type Error = moleculewire.Error

type Provider struct{ transport moleculewire.Transport }

func New(config Config) (*Provider, error) {
	transport, err := moleculewire.New(config, 45*time.Second, 2<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{transport: transport}, nil
}

func (*Provider) Name() string      { return "molecule" }
func (Provider) String() string     { return "Molecule hosted uptime provider" }
func (p Provider) GoString() string { return p.String() }

func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key: "MOLECULE_API_KEY", Required: &required, HelpURL: "https://www.molecule.dev", Example: "mk_...",
		Description: "molecule.dev project API key — Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
	}}
}

func (p *Provider) Probe(ctx context.Context, spec uptime.Spec) (uptime.Result, error) {
	normalized, err := uptime.Normalize(spec)
	if err != nil {
		return uptime.Result{}, moleculewire.InvalidInput()
	}
	result, err := moleculewire.Post[uptime.Result](ctx, p.transport, "/uptime/probe", normalized)
	if err != nil {
		return uptime.Result{}, err
	}
	switch result.Status {
	case uptime.Operational, uptime.Degraded, uptime.Down:
	default:
		return uptime.Result{}, moleculewire.UpstreamError()
	}
	if result.CheckedAt == "" {
		return uptime.Result{}, moleculewire.UpstreamError()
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

func (PushSubscription) String() string     { return "Uptime alert push subscription" }
func (s PushSubscription) GoString() string { return s.String() }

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
	if err != nil || input.IntervalSeconds < MinIntervalSeconds || input.IntervalSeconds > MaxIntervalSeconds || input.ClearAlert && input.AlertPush != nil {
		return Monitor{}, moleculewire.InvalidInput()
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
	result, err := moleculewire.Post[struct {
		Monitor Monitor `json:"monitor"`
	}](ctx, p.transport, "/uptime/schedule", body)
	if err != nil {
		return Monitor{}, err
	}
	if result.Monitor.ID == "" {
		return Monitor{}, moleculewire.UpstreamError()
	}
	return result.Monitor, nil
}

func (p *Provider) ListMonitors(ctx context.Context) ([]Monitor, error) {
	result, err := moleculewire.Post[struct {
		Monitors []Monitor `json:"monitors"`
	}](ctx, p.transport, "/uptime/monitors", struct{}{})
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
	if id == "" || limit < 1 || limit > MaxHistoryLimit {
		return History{}, moleculewire.InvalidInput()
	}
	return moleculewire.Post[History](ctx, p.transport, "/uptime/history", struct {
		MonitorID string `json:"monitorId"`
		Limit     int    `json:"limit"`
	}{id, limit})
}

func (p *Provider) RemoveMonitor(ctx context.Context, id string) (Removal, error) {
	if id == "" {
		return Removal{}, moleculewire.InvalidInput()
	}
	return moleculewire.Post[Removal](ctx, p.transport, "/uptime/remove", struct {
		ID string `json:"id"`
	}{id})
}

var _ uptime.Provider = (*Provider)(nil)
