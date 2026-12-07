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
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "subscribers"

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
	email   = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)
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

func (s *Service) Manager(ctx context.Context, actor string) (manager *Manager, err error) {
	if s.access == nil || !uuid.Valid(actor) {
		return nil, ErrForbidden
	}
	defer func() {
		if recover() != nil {
			manager, err = nil, ErrForbidden
		}
	}()
	allowed, err := s.access.Can(ctx, "user:"+actor, "manage", "subscriber", permissions.Evaluation{})
	if err != nil || !allowed {
		return nil, ErrForbidden
	}
	return &Manager{service: s}, nil
}

func (m *Manager) Create(ctx context.Context, input Input) (Created, error) {
	if m == nil || m.service == nil {
		return Created{}, ErrForbidden
	}
	if !validChannel(input.Channel) {
		return Created{}, ErrInvalidChannel
	}
	if !validAddress(input.Channel, input.Address) {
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
	confirm, optOut := token(), token()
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
	result, err := decode(value.Data)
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
	if query.Channel != "" && !validChannel(query.Channel) {
		return Page{}, ErrInvalidChannel
	}
	if query.Status != "" && !slices.Contains([]Status{Pending, Confirmed, Unsubscribed}, query.Status) {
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
		item, err := decode(row)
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
	var result Subscriber
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		condition := equal(column, tokenDigest(raw))
		item, err := first(ctx, tx, []database.Condition{condition})
		if errors.Is(err, ErrNotFound) {
			// A database provisioned by the TypeScript runtime may still
			// hold a plaintext token. It remains usable after migration.
			condition.Value = raw
			item, err = first(ctx, tx, []database.Condition{condition})
		}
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
			return nil
		}
		now := s.clock().UTC()
		_, err = tx.UpdateMany(ctx, table, where, database.Record{"status": string(status), timestamp: now, "updatedAt": now})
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
	return decode(rows[0])
}

func decode(row database.Record) (Subscriber, error) {
	result := Subscriber{ID: resourcewire.ID(row["id"]), Topic: resourcewire.OptionalString(row["topic"]),
		ConfirmedAt: resourcewire.OptionalTime(row["confirmedAt"]), UnsubscribedAt: resourcewire.OptionalTime(row["unsubscribedAt"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	result.Address, _ = row["address"].(string)
	status, _ := row["status"].(string)
	channel, _ := row["channel"].(string)
	result.Status, result.Channel = Status(status), Channel(channel)
	if result.ID == "" || !validChannel(result.Channel) {
		return Subscriber{}, errors.New("subscriber: malformed stored row")
	}
	if raw := resourcewire.OptionalString(row["metadata"]); raw != nil {
		value := bytes.TrimSpace([]byte(*raw))
		if len(value) != 0 && json.Valid(value) && (value[0] == '{' || value[0] == '[') {
			result.Metadata = json.RawMessage(value)
		}
	}
	return result, nil
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func validChannel(channel Channel) bool {
	return channel == Email || channel == SMS || channel == Webhook
}

func validAddress(channel Channel, address string) bool {
	if address == "" || len(address) > 2048 {
		return false
	}
	switch channel {
	case Email:
		return email.MatchString(address)
	case SMS:
		return phone.MatchString(address)
	case Webhook:
		_, err := uptime.Target(address)
		return err == nil
	default:
		return false
	}
}

func token() string {
	bytes := [32]byte{}
	rand.Read(bytes[:])
	return base64.RawURLEncoding.EncodeToString(bytes[:])
}

func tokenDigest(raw string) string {
	hash := sha256.Sum256([]byte(raw))
	return "sha256:" + base64.RawURLEncoding.EncodeToString(hash[:])
}
