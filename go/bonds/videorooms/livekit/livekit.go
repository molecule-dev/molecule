// Package livekit implements token-gated LiveKit rooms using its Twirp API.
package livekit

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

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/videorooms"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var (
	ErrInput     = errors.New("livekit: invalid room or token options")
	ErrPublic    = errors.New("livekit: public rooms are unavailable on a token-gated server")
	ErrRecording = errors.New("livekit: recording requires a configured egress destination")
	ErrResponse  = errors.New("livekit: invalid provider response")
	validName    = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
)

const service = "/twirp/livekit."

type Config struct {
	Host              string
	APIKey, APISecret string `json:"-"`
	DefaultTokenTTL   time.Duration
	Timeout           time.Duration
	Clock             func() time.Time
	HTTP              httpclient.Client
	// RecordingEgress returns LiveKit's RoomEgress JSON object for this room.
	RecordingEgress func(context.Context, string) (json.RawMessage, error)
}

func (Config) String() string     { return "LiveKit video rooms configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	wire   vendorwire.Transport
	join   string
	issuer string
	secret []byte
	ttl    time.Duration
	clock  func() time.Time
	egress func(context.Context, string) (json.RawMessage, error)
}

var _ videorooms.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	environmentHost := os.Getenv("LIVEKIT_URL")
	if cfg.Host == "" {
		cfg.Host = environmentHost
	}
	base, join, err := serverOrigins(cfg.Host)
	if err != nil {
		return nil, err
	}
	environmentBase, _, _ := serverOrigins(environmentHost)
	if cfg.HTTP == nil && base == environmentBase {
		if cfg.APIKey == "" {
			cfg.APIKey = os.Getenv("LIVEKIT_API_KEY")
		}
		if cfg.APISecret == "" {
			cfg.APISecret = os.Getenv("LIVEKIT_API_SECRET")
		}
	}
	if cfg.Host == "" || cfg.APIKey == "" || cfg.APISecret == "" || strings.ContainsAny(cfg.APIKey+cfg.APISecret, "\x00\r\n") || cfg.DefaultTokenTTL < 0 {
		return nil, errors.New("livekit: host, API key and API secret are required")
	}
	if cfg.HTTP == nil {
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: cfg.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(base, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	if cfg.DefaultTokenTTL == 0 {
		cfg.DefaultTokenTTL = 6 * time.Hour
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	return &Provider{wire: wire, join: join, issuer: cfg.APIKey, secret: []byte(cfg.APISecret), ttl: cfg.DefaultTokenTTL,
		clock: cfg.Clock, egress: cfg.RecordingEgress}, nil
}

func serverOrigins(raw string) (string, string, error) {
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	host, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || host.Hostname() == "" || host.User != nil || host.Path != "" || host.RawQuery != "" || host.ForceQuery || host.Fragment != "" {
		return "", "", errors.New("livekit: invalid server origin")
	}
	var joinScheme string
	switch host.Scheme {
	case "https", "wss":
		host.Scheme, joinScheme = "https", "wss"
	case "http", "ws":
		host.Scheme, joinScheme = "http", "ws"
	default:
		return "", "", errors.New("livekit: invalid server scheme")
	}
	base := host.String()
	host.Scheme = joinScheme
	return base, host.String(), nil
}

func (*Provider) String() string     { return "LiveKit video rooms provider" }
func (p *Provider) GoString() string { return p.String() }

type roomData struct {
	Name            string `json:"name"`
	MaxParticipants *int   `json:"maxParticipants"`
	CapacitySnake   *int   `json:"max_participants"`
	Recording       *bool  `json:"activeRecording"`
	RecordingSnake  *bool  `json:"active_recording"`
}

func (p *Provider) CreateRoom(ctx context.Context, opts videorooms.CreateOptions) (videorooms.Created, error) {
	if opts.Privacy == videorooms.Public {
		return videorooms.Created{}, ErrPublic
	}
	if opts.Privacy != "" && opts.Privacy != videorooms.Private || opts.MaxParticipants != nil && *opts.MaxParticipants < 1 {
		return videorooms.Created{}, ErrInput
	}
	if opts.Name == "" {
		opts.Name = "room-" + uuid.New()
	}
	if !isRoom(opts.Name) {
		return videorooms.Created{}, ErrInput
	}
	var emptyTimeout uint32
	if opts.ExpiresAt != nil {
		seconds := opts.ExpiresAt.Sub(p.clock()).Seconds()
		if seconds < 1 || seconds > float64(^uint32(0)) {
			return videorooms.Created{}, ErrInput
		}
		emptyTimeout = uint32(seconds)
	}
	var egress json.RawMessage
	if opts.Recording != nil && *opts.Recording {
		if p.egress == nil {
			return videorooms.Created{}, ErrRecording
		}
		var err error
		egress, err = p.egress(ctx, opts.Name)
		var output map[string]json.RawMessage
		if err != nil || json.Unmarshal(egress, &output) != nil || len(output) == 0 {
			return videorooms.Created{}, ErrRecording
		}
	}
	token, err := p.CreateMeetingToken(ctx, opts.Name, videorooms.TokenOptions{IsOwner: true, ExpiresAt: opts.ExpiresAt})
	if err != nil {
		return videorooms.Created{}, err
	}
	request := struct {
		Name            string          `json:"name"`
		EmptyTimeout    uint32          `json:"empty_timeout,omitempty"`
		MaxParticipants *int            `json:"max_participants,omitempty"`
		Egress          json.RawMessage `json:"egress,omitempty"`
	}{opts.Name, emptyTimeout, opts.MaxParticipants, egress}
	var response roomData
	if err := p.call(ctx, "RoomService/CreateRoom", grant{RoomCreate: true}, request, &response); err != nil {
		return videorooms.Created{}, err
	}
	if response.Name != opts.Name {
		return videorooms.Created{}, ErrResponse
	}
	room := p.room(response)
	room.ExpiresAt = opts.ExpiresAt
	if len(egress) != 0 {
		on := true
		room.Recording = &on
	}
	return videorooms.Created{Room: room, Token: token}, nil
}

func (p *Provider) GetRoom(ctx context.Context, name string) (videorooms.Room, error) {
	if !isRoom(name) {
		return videorooms.Room{}, ErrInput
	}
	var response struct{ Rooms []roomData }
	if err := p.call(ctx, "RoomService/ListRooms", grant{RoomList: true}, map[string][]string{"names": {name}}, &response); err != nil {
		return videorooms.Room{}, err
	}
	for _, row := range response.Rooms {
		if row.Name == name {
			return p.room(row), nil
		}
	}
	return videorooms.Room{}, videorooms.ErrNotFound
}

func (p *Provider) DeleteRoom(ctx context.Context, name string) error {
	if !isRoom(name) {
		return ErrInput
	}
	err := p.call(ctx, "RoomService/DeleteRoom", grant{RoomCreate: true}, map[string]string{"room": name}, nil)
	var failure *vendorwire.Failure
	if errors.As(err, &failure) && failure.Status == 404 {
		return nil
	}
	return err
}

type grant struct {
	Room                 string `json:"room,omitempty"`
	RoomJoin             bool   `json:"roomJoin,omitempty"`
	RoomAdmin            bool   `json:"roomAdmin,omitempty"`
	RoomCreate           bool   `json:"roomCreate,omitempty"`
	RoomList             bool   `json:"roomList,omitempty"`
	RoomRecord           bool   `json:"roomRecord,omitempty"`
	CanPublish           bool   `json:"canPublish,omitempty"`
	CanSubscribe         bool   `json:"canSubscribe,omitempty"`
	CanPublishData       bool   `json:"canPublishData,omitempty"`
	CanUpdateOwnMetadata bool   `json:"canUpdateOwnMetadata,omitempty"`
}

type claims struct {
	jwt.RegisteredClaims
	Name  string `json:"name,omitempty"`
	Video grant  `json:"video"`
}

func (p *Provider) CreateMeetingToken(ctx context.Context, name string, opts videorooms.TokenOptions) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !isRoom(name) || len(opts.UserName) > 256 || strings.ContainsAny(opts.UserName, "\x00\r\n") {
		return "", ErrInput
	}
	now := p.clock()
	expires := now.Add(p.ttl)
	if opts.ExpiresAt != nil {
		expires = *opts.ExpiresAt
	}
	if expires.Unix() <= now.Unix() {
		return "", ErrInput
	}
	identity := opts.UserName
	if identity == "" {
		identity = uuid.New()
	}
	permissions := grant{Room: name, RoomJoin: true, RoomAdmin: opts.IsOwner, CanPublish: true, CanSubscribe: true,
		CanPublishData: true, CanUpdateOwnMetadata: opts.IsOwner}
	return p.sign(identity, opts.UserName, permissions, now, expires)
}

func (p *Provider) sign(identity, display string, permissions grant, now, expires time.Time) (string, error) {
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims{
		RegisteredClaims: jwt.RegisteredClaims{Issuer: p.issuer, Subject: identity, NotBefore: jwt.NewNumericDate(now),
			IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(expires)},
		Name: display, Video: permissions,
	}).SignedString(p.secret)
}

func (p *Provider) call(ctx context.Context, endpoint string, permission grant, request, output any) error {
	now := p.clock()
	key, err := p.sign("", "", permission, now, now.Add(time.Minute))
	if err != nil {
		return err
	}
	response, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: service + endpoint, Body: request,
		Header: http.Header{"Authorization": {"Bearer " + key}, "Accept": {"application/json"}}})
	if err == nil && output != nil && json.Unmarshal(response.Body, output) != nil {
		return ErrResponse
	}
	return err
}

func (p *Provider) room(data roomData) videorooms.Room {
	capacity := first(data.MaxParticipants, data.CapacitySnake)
	if capacity != nil && *capacity < 1 {
		capacity = nil
	}
	return videorooms.Room{Name: data.Name, URL: p.join, Privacy: videorooms.Private, MaxParticipants: capacity,
		Recording: first(data.Recording, data.RecordingSnake)}
}

func first[T any](a, b *T) *T {
	if a != nil {
		return a
	}
	return b
}

func isRoom(name string) bool { return validName.MatchString(name) && name != "." && name != ".." }
