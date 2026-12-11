// Package fitbit links Fitbit accounts and normalizes Web API metrics.
package fitbit

import (
	"context"
	"crypto/subtle"
	"errors"
	"regexp"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/wearable/internal/wearablewire"
	"github.com/molecule-dev/molecule/go/core/wearable"
)

const Name = "fitbit"

// CodeVerifierStore stores one-time PKCE values under an OAuth state or code.
// Take must remove the value atomically, and the store should expire old values.
type CodeVerifierStore interface {
	Put(context.Context, string, string) error
	Take(context.Context, string) (string, error)
}

type OAuthConfig = wearablewire.Config
type Authorization = wearablewire.Authorization

type Config struct {
	OAuthConfig
	Verifiers CodeVerifierStore
}

type Provider struct {
	session   *wearablewire.Client
	verifiers CodeVerifierStore
}

var _ wearable.Provider = (*Provider)(nil)
var verifierPattern = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)
var errVerifierStore = errors.New("fitbit: a one-time PKCE verifier store is required")

func New(config Config) (*Provider, error) {
	client, err := wearablewire.New(config.OAuthConfig, wearablewire.Defaults{
		Name: Name, Environment: "OAUTH_FITBIT", Metric: true,
		APIBaseURL: "https://api.fitbit.com/1", AuthorizationURL: "https://www.fitbit.com/oauth2/authorize",
		TokenURL: "https://api.fitbit.com/oauth2/token", RevocationURL: "https://api.fitbit.com/oauth2/revoke",
		Scopes: []string{"activity", "heartrate", "sleep", "weight", "profile"},
	})
	if err != nil {
		return nil, err
	}
	return &Provider{session: client, verifiers: config.Verifiers}, nil
}

func (*Provider) Name() string { return Name }

func (p *Provider) StartAuthorize(ctx context.Context) (Authorization, error) {
	if p.verifiers == nil {
		return Authorization{}, errVerifierStore
	}
	start, verifier, err := p.session.StartAuthorize(true)
	if err != nil {
		return Authorization{}, err
	}
	if err := p.verifiers.Put(ctx, start.State, verifier); err != nil {
		return Authorization{}, wearable.ErrAuthorization
	}
	return start, nil
}

// Connect expects the host to validate state and store its verifier under code.
// ConnectCallback handles the state check and one-time lookup together.
func (p *Provider) Connect(ctx context.Context, userID, code string) (wearable.Connection, error) {
	return p.takeAndConnect(ctx, userID, code, code)
}

// ConnectCallback compares the callback state with the value held by the
// trusted host for the authenticated user's session.
func (p *Provider) ConnectCallback(ctx context.Context, userID, code, state, expectedState string) (wearable.Connection, error) {
	if expectedState == "" || subtle.ConstantTimeCompare([]byte(state), []byte(expectedState)) != 1 {
		return wearable.Connection{}, wearable.ErrAuthorization
	}
	return p.takeAndConnect(ctx, userID, code, state)
}

func (p *Provider) takeAndConnect(ctx context.Context, userID, code, key string) (wearable.Connection, error) {
	if p.verifiers == nil {
		return wearable.Connection{}, errVerifierStore
	}
	if key == "" || code == "" {
		return wearable.Connection{}, wearable.ErrAuthorization
	}
	verifier, err := p.verifiers.Take(ctx, key)
	if err != nil {
		return wearable.Connection{}, wearable.ErrAuthorization
	}
	return p.ConnectWithVerifier(ctx, userID, code, verifier)
}

func (p *Provider) ConnectWithVerifier(ctx context.Context, userID, code, verifier string) (wearable.Connection, error) {
	if !verifierPattern.MatchString(verifier) {
		return wearable.Connection{}, wearable.ErrAuthorization
	}
	return p.session.Connect(ctx, userID, code, verifier)
}

func (p *Provider) RefreshConnection(ctx context.Context, userID string) (wearable.Connection, error) {
	return p.session.RefreshConnection(ctx, userID)
}

func (p *Provider) Disconnect(ctx context.Context, userID string) error {
	return p.session.Disconnect(ctx, userID)
}

func (p *Provider) GetDailyActivity(ctx context.Context, userID string, day wearable.Date) (wearable.DailyActivity, error) {
	if _, err := day.Parse(); err != nil {
		return wearable.DailyActivity{}, err
	}
	resp, err := wearablewire.Get[struct{ Summary activity }](ctx, p.session, userID, "/user/-/activities/date/"+string(day)+".json", nil)
	if err != nil {
		return wearable.DailyActivity{}, err
	}
	return resp.Summary.normalize(day), nil
}

func (p *Provider) GetDailySleep(ctx context.Context, userID string, day wearable.Date) ([]wearable.SleepSession, error) {
	if _, err := day.Parse(); err != nil {
		return nil, err
	}
	resp, err := wearablewire.Get[struct{ Sleep []sleep }](ctx, p.session, userID, "/user/-/sleep/date/"+string(day)+".json", nil)
	if err != nil {
		return nil, err
	}
	return normalizeSleep(day, resp.Sleep), nil
}

func (p *Provider) GetDailyHeartRate(ctx context.Context, userID string, day wearable.Date) (wearable.HeartRateSummary, error) {
	if _, err := day.Parse(); err != nil {
		return wearable.HeartRateSummary{}, err
	}
	resp, err := wearablewire.Get[struct {
		Heart []heartRate `json:"activities-heart"`
	}](ctx, p.session, userID, "/user/-/activities/heart/date/"+string(day)+"/1d.json", nil)
	if err != nil {
		return wearable.HeartRateSummary{}, err
	}
	if len(resp.Heart) == 0 {
		return wearable.HeartRateSummary{Date: day}, nil
	}
	return resp.Heart[0].normalize(day), nil
}

func (p *Provider) GetWeight(ctx context.Context, userID string, days wearable.DateRange) ([]wearable.WeightEntry, error) {
	start, end, err := days.Parse()
	if err != nil {
		return nil, err
	}
	if limit := start.AddDate(0, 0, 30); end.After(limit) {
		end = limit
	}
	path := "/user/-/body/log/weight/date/" + start.Format(time.DateOnly) + "/" + end.Format(time.DateOnly) + ".json"
	resp, err := wearablewire.Get[struct{ Weight []weight }](ctx, p.session, userID, path, nil)
	if err != nil {
		return nil, err
	}
	return normalizeWeights(resp.Weight, start, end), nil
}
