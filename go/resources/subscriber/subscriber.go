// Package subscriber manages opt-in, verified subscriber channels.
package subscriber

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const table = "subscribers"

const (
	PermissionAction   = "manage"
	PermissionResource = "subscriber"
	AdminPermission    = PermissionResource + ":" + PermissionAction
)

type Channel string
type Status string

const (
	Email        Channel = "email"
	SMS          Channel = "sms"
	Webhook      Channel = "webhook"
	Pending      Status  = "pending"
	Confirmed    Status  = "confirmed"
	Unsubscribed Status  = "unsubscribed"
)

var (
	ErrForbidden      = errors.New("subscriber: administrator permission required")
	ErrInvalidChannel = errors.New("subscriber: invalid channel")
	ErrInvalidAddress = errors.New("subscriber: invalid address")
	ErrInvalidStatus  = errors.New("subscriber: invalid status")
	ErrAlreadyExists  = errors.New("subscriber: subscription already exists")
	ErrNotFound       = errors.New("subscriber: subscription not found")
	ErrInvalidToken   = errors.New("subscriber: invalid confirmation or unsubscribe token")
	ErrUnsubscribed   = errors.New("subscriber: subscription is unsubscribed")
)

var (
	columns = []string{"id", "channel", "address", "topic", "status", "metadata", "confirmedAt", "unsubscribedAt", "createdAt", "updatedAt"}
	phone   = regexp.MustCompile(`^\+?[1-9][0-9]{6,14}$`)
)

type Subscriber struct {
	ID             string          `json:"id"`
	Channel        Channel         `json:"channel"`
	Address        string          `json:"address"`
	Topic          *string         `json:"topic"`
	Status         Status          `json:"status"`
	Metadata       json.RawMessage `json:"metadata"`
	ConfirmedAt    *string         `json:"confirmedAt"`
	UnsubscribedAt *string         `json:"unsubscribedAt"`
	CreatedAt      string          `json:"createdAt"`
	UpdatedAt      string          `json:"updatedAt"`
}

type Input struct {
	Channel  Channel
	Address  string
	Topic    *string
	Metadata json.RawMessage
}

type Created struct {
	Subscriber       Subscriber `json:"subscriber"`
	ConfirmToken     string     `json:"confirmToken"`
	UnsubscribeToken string     `json:"unsubscribeToken"`
}

type Query struct {
	Channel     Channel
	Status      Status
	Topic       *string
	Page, Limit int
}

type Page struct {
	Data  []Subscriber `json:"data"`
	Total int64        `json:"total"`
	Page  int          `json:"page"`
	Limit int          `json:"limit"`
}

type Service struct {
	store  database.TransactionalDataStore
	access permissions.Provider
	clock  func() time.Time
}

func New(store database.TransactionalDataStore, access permissions.Provider, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, access: access, clock: clock}
}

// Manager is usable only after the actor passes the subscriber policy.
type Manager struct{ service *Service }

func (s *Service) Manager(ctx context.Context, actor string) (*Manager, error) {
	return s.SessionManager(ctx, jwt.Claims{UserID: actor})
}

// SessionManager accepts an authenticated actor's verified session claims.
func (s *Service) SessionManager(ctx context.Context, session jwt.Claims) (*Manager, error) {
	if !uuid.Valid(session.UserID) {
		return nil, ErrForbidden
	}
	if session.Authorization.AllowsAdministration(AdminPermission) ||
		permissions.UserAllowed(ctx, s.access, session.UserID, PermissionAction, PermissionResource) {
		return &Manager{service: s}, nil
	}
	return nil, ErrForbidden
}

func (m *Manager) Create(ctx context.Context, input Input) (Created, error) {
	if m == nil || m.service == nil {
		return Created{}, ErrForbidden
	}
	if !IsChannel(input.Channel) {
		return Created{}, ErrInvalidChannel
	}
	if !IsValidAddress(input.Channel, input.Address) {
		return Created{}, ErrInvalidAddress
	}
	var metadata any
	if len(input.Metadata) != 0 && json.Valid(input.Metadata) && string(input.Metadata) != "null" {
		metadata = string(input.Metadata)
	}
	topic := input.Topic
	if topic != nil && *topic == "" {
		topic = nil
	}
	confirm, err := GenerateToken(0)
	if err != nil {
		return Created{}, err
	}
	optOut, err := GenerateToken(0)
	if err != nil {
		return Created{}, err
	}
	id := uuid.New()
	now := m.service.clock().UTC()
	value, err := m.service.store.Create(ctx, table, database.Record{"id": id, "channel": string(input.Channel),
		"address": input.Address, "topic": topic, "status": string(Pending), "metadata": metadata,
		"confirmToken": tokenDigest(confirm), "unsubscribeToken": tokenDigest(optOut), "createdAt": now, "updatedAt": now})
	if err != nil {
		var conflict *database.UniqueViolation
		if errors.As(err, &conflict) {
			return Created{}, ErrAlreadyExists
		}
		return Created{}, err
	}
	if value.Data == nil {
		return Created{}, errors.New("subscriber: database omitted the created row")
	}
	value.Data["metadata"] = metadata
	result, err := ToPublicSubscriber(value.Data)
	if err != nil {
		return Created{}, err
	}
	return Created{Subscriber: result, ConfirmToken: confirm, UnsubscribeToken: optOut}, nil
}

func (m *Manager) Get(ctx context.Context, id string) (Subscriber, error) {
	if m == nil || m.service == nil {
		return Subscriber{}, ErrForbidden
	}
	if !uuid.Valid(id) {
		return Subscriber{}, ErrNotFound
	}
	return first(ctx, m.service.store, []database.Condition{equal("id", id)})
}

func (m *Manager) List(ctx context.Context, query Query) (Page, error) {
	if m == nil || m.service == nil {
		return Page{}, ErrForbidden
	}
	if query.Channel != "" && !IsChannel(query.Channel) {
		return Page{}, ErrInvalidChannel
	}
	if query.Status != "" && !IsStatus(query.Status) {
		return Page{}, ErrInvalidStatus
	}
	where := make([]database.Condition, 0, 3)
	if query.Channel != "" {
		where = append(where, equal("channel", string(query.Channel)))
	}
	if query.Status != "" {
		where = append(where, equal("status", string(query.Status)))
	}
	if query.Topic != nil {
		where = append(where, equal("topic", *query.Topic))
	}
	limit := query.Limit
	if limit == 0 {
		limit = 20
	}
	limit = min(100, max(1, limit))
	page := min(21474836, max(1, query.Page))
	rows, err := m.service.store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"metadata"}, Where: where,
		Order: []database.Order{{Field: "createdAt", Descending: true}, {Field: "id"}}, Limit: &limit, Offset: (page - 1) * limit,
	})
	if err != nil {
		return Page{}, err
	}
	total, err := m.service.store.Count(ctx, table, where)
	if err != nil {
		return Page{}, err
	}
	result := Page{Data: make([]Subscriber, 0, len(rows)), Page: page, Limit: limit, Total: total}
	for _, row := range rows {
		item, err := ToPublicSubscriber(row)
		if err != nil {
			return Page{}, err
		}
		result.Data = append(result.Data, item)
	}
	return result, nil
}

func (m *Manager) Delete(ctx context.Context, id string) error {
	if m == nil || m.service == nil {
		return ErrForbidden
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	result, err := m.service.store.DeleteByID(ctx, table, id)
	if err != nil {
		return err
	}
	if result.Affected != 1 {
		return ErrNotFound
	}
	return nil
}

func (s *Service) Confirm(ctx context.Context, token string) (Subscriber, error) {
	return s.transition(ctx, "confirmToken", "confirmedAt", token, Confirmed)
}

func (s *Service) Unsubscribe(ctx context.Context, token string) (Subscriber, error) {
	return s.transition(ctx, "unsubscribeToken", "unsubscribedAt", token, Unsubscribed)
}

func (s *Service) transition(ctx context.Context, column, timestamp, raw string, status Status) (Subscriber, error) {
	if len(raw) != 43 {
		return Subscriber{}, ErrInvalidToken
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(raw)
	if err != nil || len(decoded) != 32 {
		return Subscriber{}, ErrInvalidToken
	}
	digest := tokenDigest(raw)
	var result Subscriber
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		// Legacy subscribers store the original token while new rows store its
		// digest. Both predicates remain valid while another request migrates it.
		condition := database.Condition{Field: column, Operator: database.In, Value: []string{digest, raw}}
		item, err := first(ctx, tx, []database.Condition{condition})
		if errors.Is(err, ErrNotFound) {
			return ErrInvalidToken
		}
		if err != nil {
			return err
		}
		where := []database.Condition{condition, equal("id", item.ID)}
		claimed, err := tx.UpdateMany(ctx, table, where, database.Record{"id": item.ID})
		if err != nil {
			return err
		}
		if claimed.Affected != 1 {
			return ErrInvalidToken
		}
		item, err = first(ctx, tx, []database.Condition{equal("id", item.ID)})
		if err != nil {
			return err
		}
		if item.Status == Unsubscribed && status == Confirmed {
			return ErrUnsubscribed
		}
		if item.Status == status {
			result = item
			_, err := tx.UpdateMany(ctx, table, []database.Condition{equal("id", item.ID), equal(column, raw)}, database.Record{column: digest})
			return err
		}
		now := s.clock().UTC()
		_, err = tx.UpdateMany(ctx, table, where, database.Record{"status": string(status), timestamp: now, "updatedAt": now, column: digest})
		if err != nil {
			return err
		}
		result, err = first(ctx, tx, []database.Condition{equal("id", item.ID)})
		return err
	})
	return result, err
}

func first(ctx context.Context, store database.DataStore, where []database.Condition) (Subscriber, error) {
	limit := 1
	rows, err := store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"metadata"}, Where: where, Limit: &limit})
	if err != nil {
		return Subscriber{}, err
	}
	if len(rows) == 0 {
		return Subscriber{}, ErrNotFound
	}
	return ToPublicSubscriber(rows[0])
}

// ToPublicSubscriber converts persisted data without copying either bearer token.
func ToPublicSubscriber(row database.Record) (Subscriber, error) {
	result := Subscriber{ID: resourcewire.ID(row["id"]), Topic: resourcewire.OptionalString(row["topic"]),
		ConfirmedAt: resourcewire.OptionalTime(row["confirmedAt"]), UnsubscribedAt: resourcewire.OptionalTime(row["unsubscribedAt"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	result.Address, _ = row["address"].(string)
	status, _ := row["status"].(string)
	channel, _ := row["channel"].(string)
	result.Status, result.Channel = Status(status), Channel(channel)
	if result.ID == "" || !IsChannel(result.Channel) || !IsStatus(result.Status) {
		return Subscriber{}, errors.New("subscriber: malformed stored row")
	}
	if raw, err := resourcewire.DecodeJSON[json.RawMessage](row["metadata"]); err == nil {
		result.Metadata = ParseMetadata(raw)
	}
	return result, nil
}

// ParseMetadata retains valid JSON objects and arrays. Missing or malformed data yields nil.
func ParseMetadata(raw json.RawMessage) json.RawMessage {
	value := bytes.TrimSpace(raw)
	if len(value) == 0 || (value[0] != '{' && value[0] != '[') || !json.Valid(value) {
		return nil
	}
	return bytes.Clone(value)
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func IsChannel(channel Channel) bool {
	return channel == Email || channel == SMS || channel == Webhook
}

func IsStatus(status Status) bool {
	return status == Pending || status == Confirmed || status == Unsubscribed
}

func IsValidAddress(channel Channel, address string) bool {
	if address == "" || len(address) > 2048 {
		return false
	}
	switch channel {
	case Email:
		return validation.IsEmail(address, false)
	case SMS:
		return phone.MatchString(address)
	case Webhook:
		_, err := uptime.Target(address)
		return err == nil
	default:
		return false
	}
}

// GenerateToken returns a random URL-safe token. Zero selects the default 32 bytes.
func GenerateToken(size int) (string, error) {
	if size == 0 {
		size = 32
	}
	if size < 1 || size > 1024 {
		return "", errors.New("subscriber: invalid token size")
	}
	buffer := make([]byte, size)
	if _, err := rand.Read(buffer); err != nil {
		return "", errors.New("subscriber: could not generate token")
	}
	return base64.RawURLEncoding.EncodeToString(buffer), nil
}

func tokenDigest(raw string) string {
	hash := sha256.Sum256([]byte(raw))
	return "sha256:" + base64.RawURLEncoding.EncodeToString(hash[:])
}
