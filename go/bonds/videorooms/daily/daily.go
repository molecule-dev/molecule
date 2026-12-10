// Package daily implements the Daily.co video room bond.
package daily

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/videorooms"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var (
	ErrInput    = errors.New("daily: invalid room or token options")
	ErrResponse = errors.New("daily: invalid provider response")
	roomName    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
)

type Config struct {
	APIKey  string `json:"-"`
	BaseURL string
	Clock   func() time.Time
	Timeout time.Duration
	HTTP    httpclient.Client
}

func (Config) String() string     { return "Daily.co video rooms configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	wire   vendorwire.Transport
	apiKey string
	clock  func() time.Time
}

var _ videorooms.Provider = (*Provider)(nil)

const defaultAPIURL = "https://api.daily.co/v1"

func New(cfg Config) (*Provider, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = defaultAPIURL
	}
	if cfg.APIKey == "" && strings.TrimRight(cfg.BaseURL, "/") == defaultAPIURL && cfg.HTTP == nil {
		cfg.APIKey = os.Getenv("DAILY_CO_API_KEY")
	}
	if cfg.APIKey == "" || strings.ContainsAny(cfg.APIKey, "\x00\r\n") {
		return nil, errors.New("daily: API key is required")
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 2 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, apiKey: cfg.APIKey, clock: cfg.Clock}, nil
}

func (*Provider) String() string     { return "Daily.co video rooms provider" }
func (p *Provider) GoString() string { return p.String() }

type properties struct {
	Expiry          *int64          `json:"exp,omitempty"`
	MaxParticipants *int            `json:"max_participants,omitempty"`
	Recording       json.RawMessage `json:"enable_recording,omitempty"`
}

type roomRequest struct {
	Name       string             `json:"name,omitempty"`
	Privacy    videorooms.Privacy `json:"privacy"`
	Properties *properties        `json:"properties,omitempty"`
}

type roomResponse struct {
	Name    string             `json:"name"`
	URL     string             `json:"url"`
	Privacy videorooms.Privacy `json:"privacy"`
	Config  properties         `json:"config"`
}

func (p *Provider) CreateRoom(ctx context.Context, opts videorooms.CreateOptions) (videorooms.Created, error) {
	if opts.Privacy == "" {
		opts.Privacy = videorooms.Private
	}
	if opts.Name != "" && !roomName.MatchString(opts.Name) || opts.Privacy != videorooms.Private && opts.Privacy != videorooms.Public ||
		opts.MaxParticipants != nil && *opts.MaxParticipants < 1 || opts.ExpiresAt != nil && !opts.ExpiresAt.After(p.clock()) {
		return videorooms.Created{}, ErrInput
	}
	settings := properties{Expiry: seconds(opts.ExpiresAt), MaxParticipants: opts.MaxParticipants}
	if opts.Recording != nil {
		wire := json.RawMessage("null")
		if *opts.Recording {
			wire = json.RawMessage(`"cloud"`)
		}
		settings.Recording = wire
	}
	input := roomRequest{Name: opts.Name, Privacy: opts.Privacy}
	if settings.Expiry != nil || settings.MaxParticipants != nil || opts.Recording != nil {
		input.Properties = &settings
	}
	var response roomResponse
	if err := p.call(ctx, http.MethodPost, "/rooms", nil, input, &response); err != nil {
		return videorooms.Created{}, err
	}
	room, err := response.room()
	if err == nil && opts.Recording != nil && !*opts.Recording && room.Recording == nil {
		disabled := false
		room.Recording = &disabled
	}
	return videorooms.Created{Room: room}, err
}

func (p *Provider) DeleteRoom(ctx context.Context, name string) error {
	if !roomName.MatchString(name) {
		return ErrInput
	}
	err := p.call(ctx, http.MethodDelete, "/rooms/"+name, nil, nil, nil)
	if isStatus(err, 404) {
		return nil
	}
	return err
}

func (p *Provider) GetRoom(ctx context.Context, name string) (videorooms.Room, error) {
	if !roomName.MatchString(name) {
		return videorooms.Room{}, ErrInput
	}
	var response roomResponse
	if err := p.call(ctx, http.MethodGet, "/rooms/"+name, nil, nil, &response); err != nil {
		if isStatus(err, 404) {
			err = videorooms.ErrNotFound
		}
		return videorooms.Room{}, err
	}
	return response.room()
}

func (p *Provider) CreateMeetingToken(ctx context.Context, room string, opts videorooms.TokenOptions) (string, error) {
	now := p.clock()
	if opts.ExpiresAt == nil {
		expiration := now.Add(15 * time.Minute)
		opts.ExpiresAt = &expiration
	}
	if !roomName.MatchString(room) || !opts.ExpiresAt.After(now) || strings.ContainsAny(opts.UserName, "\x00\r\n") {
		return "", ErrInput
	}
	payload := map[string]any{"room_name": room, "user_name": opts.UserName, "is_owner": opts.IsOwner, "exp": opts.ExpiresAt.Unix()}
	if opts.UserName == "" {
		delete(payload, "user_name")
	}
	var response struct{ Token string }
	if err := p.call(ctx, http.MethodPost, "/meeting-tokens", nil, map[string]any{"properties": payload}, &response); err != nil {
		return "", err
	}
	if response.Token == "" {
		return "", ErrResponse
	}
	return response.Token, nil
}

func (p *Provider) ListRecordings(ctx context.Context, room string) ([]videorooms.Recording, error) {
	if !roomName.MatchString(room) {
		return nil, ErrInput
	}
	var response struct {
		Data []struct {
			ID        string   `json:"id"`
			Room      string   `json:"room_name"`
			StartedAt *int64   `json:"start_ts"`
			Duration  *float64 `json:"duration"`
			Status    string   `json:"status"`
			Download  string   `json:"download_link"`
		} `json:"data"`
	}
	if err := p.call(ctx, http.MethodGet, "/recordings", url.Values{"room_name": {room}}, nil, &response); err != nil {
		return nil, err
	}
	recordings := make([]videorooms.Recording, 0, len(response.Data))
	for _, row := range response.Data {
		if row.Room == room && row.ID != "" {
			recordings = append(recordings, videorooms.Recording{ID: row.ID, RoomName: row.Room, StartedAt: fromSeconds(row.StartedAt),
				Duration: row.Duration, Status: recordingStatus(row.Status), DownloadURL: row.Download})
		}
	}
	return recordings, nil
}

func (p *Provider) call(ctx context.Context, method, path string, query url.Values, input, output any) error {
	response, err := p.wire.Do(ctx, httpclient.Request{Method: method, URL: path, Query: query, Body: input,
		Header: http.Header{"Authorization": {"Bearer " + p.apiKey}, "Accept": {"application/json"}}})
	if err == nil && output != nil && json.Unmarshal(response.Body, output) != nil {
		return ErrResponse
	}
	return err
}

func (r roomResponse) room() (videorooms.Room, error) {
	address, err := url.Parse(r.URL)
	if !roomName.MatchString(r.Name) || err != nil || address.Scheme != "https" || address.Hostname() == "" || address.User != nil {
		return videorooms.Room{}, ErrResponse
	}
	value := videorooms.Room{Name: r.Name, URL: r.URL, Privacy: r.Privacy, MaxParticipants: r.Config.MaxParticipants, ExpiresAt: fromSeconds(r.Config.Expiry)}
	if r.Config.Recording != nil {
		var mode string
		if json.Unmarshal(r.Config.Recording, &mode) != nil {
			return videorooms.Room{}, ErrResponse
		}
		enabled := mode != "" && mode != "off"
		value.Recording = &enabled
	}
	return value, nil
}

func seconds(value *time.Time) *int64 {
	if value == nil {
		return nil
	}
	stamp := value.Unix()
	return &stamp
}

func fromSeconds(value *int64) *time.Time {
	if value == nil {
		return nil
	}
	stamp := time.Unix(*value, 0).UTC()
	return &stamp
}

func recordingStatus(status string) videorooms.RecordingStatus {
	switch status {
	case "":
		return ""
	case "ready", "finished":
		return videorooms.Ready
	case "canceled", "failed":
		return videorooms.Failed
	case "deleted":
		return videorooms.Deleted
	default:
		return videorooms.Processing
	}
}

func isStatus(err error, status int) bool {
	var failure *vendorwire.Failure
	return errors.As(err, &failure) && failure.Status == status
}
