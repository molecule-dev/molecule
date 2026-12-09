// Package database stores in-app notifications on SQLite and PostgreSQL.
package database

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	center "github.com/molecule-dev/molecule/go/core/notificationcenter"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var tableName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

type Config struct {
	Table, PreferencesTable string
	Store                   database.TransactionalDataStore
	Clock                   func() time.Time
}

type Provider struct {
	notifications, preferences string
	store                      database.TransactionalDataStore
	clock                      func() time.Time
	notificationUpdatedAt      bool
	preferencesCreatedAt       bool
	preferencesUpdatedAt       bool
}

var _ center.Provider = (*Provider)(nil)

// New uses notification tables already installed by the application.
func New(config Config) (*Provider, error) {
	if config.Table == "" {
		config.Table = "notifications"
	}
	if config.PreferencesTable == "" {
		config.PreferencesTable = "notification_preferences"
	}
	if config.Table == config.PreferencesTable || !tableName.MatchString(config.Table) || !tableName.MatchString(config.PreferencesTable) {
		return nil, errors.New("notificationcenter: invalid or conflicting table names")
	}
	if config.Store == nil {
		return nil, errors.New("notificationcenter: transactional data store is required")
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{notifications: config.Table, preferences: config.PreferencesTable, store: config.Store, clock: config.Clock}, nil
}

// Open initializes the notification schema and keeps pool ownership with the caller.
func Open(ctx context.Context, pool database.Pool, config Config) (*Provider, error) {
	if pool == nil {
		return nil, errors.New("notificationcenter: database pool is required to initialize its schema")
	}
	if config.Store == nil {
		if provider, ok := pool.(database.Stores); ok {
			config.Store, _ = provider.DataStore().(database.TransactionalDataStore)
		}
	}
	p, err := New(config)
	if err != nil {
		return nil, err
	}
	if err := p.migrate(ctx, pool); err != nil {
		return nil, err
	}
	return p, nil
}

func (p *Provider) Send(ctx context.Context, userID string, notice center.Create) (center.Notification, error) {
	return p.send(ctx, p.store, userID, notice)
}

func (p *Provider) send(ctx context.Context, store database.DataStore, userID string, notice center.Create) (center.Notification, error) {
	if userID == "" {
		return center.Notification{}, errors.New("notificationcenter: user ID is required")
	}
	for _, channel := range notice.Channels {
		if !channel.Valid() {
			return center.Notification{}, errors.New("notificationcenter: invalid delivery channel")
		}
	}
	data, err := resourcewire.JSONText(notice.Data, notice.Data == nil)
	if err != nil {
		return center.Notification{}, err
	}
	channels, err := resourcewire.JSONText(notice.Channels, notice.Channels == nil)
	if err != nil {
		return center.Notification{}, err
	}
	now := p.clock().UTC()
	values := database.Record{"id": uuid.New(), "user_id": userID,
		"type": notice.Type, "title": notice.Title, "body": notice.Body, "read": false, "data": data, "channels": channels,
		"created_at": now,
	}
	if p.notificationUpdatedAt {
		values["updated_at"] = now
	}
	result, err := store.Create(ctx, p.notifications, values)
	if err != nil {
		return center.Notification{}, err
	}
	if result.Data == nil {
		return decode(values)
	}
	return decode(result.Data)
}

func (p *Provider) SendBulk(ctx context.Context, batch []center.Bulk) ([]center.Notification, error) {
	result := make([]center.Notification, 0, len(batch))
	if len(batch) == 0 {
		return result, nil
	}
	err := p.store.WithinTransaction(ctx, func(ctx context.Context, store database.DataStore) error {
		for _, entry := range batch {
			item, err := p.send(ctx, store, entry.UserID, entry.Notification)
			if err != nil {
				return err
			}
			result = append(result, item)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (p *Provider) GetAll(ctx context.Context, userID string, query center.Query) (center.Page, error) {
	limit := 50
	if query.Limit != 0 {
		limit = min(500, max(1, query.Limit))
	} else if query.LimitSet {
		limit = 0
	}
	offset := max(0, query.Offset)
	where := owner(userID)
	if query.Read != nil {
		where = append(where, equal("read", *query.Read))
	}
	if query.Type != "" {
		where = append(where, equal("type", query.Type))
	}
	if limit == 0 {
		total, err := p.store.Count(ctx, p.notifications, where)
		return center.Page{Items: []center.Notification{}, Total: total, Offset: offset}, err
	}
	rows, err := p.store.FindMany(ctx, p.notifications, database.FindOptions{Where: where, Limit: &limit, Offset: offset,
		Order: []database.Order{{Field: "created_at", Descending: true}, {Field: "id"}},
	})
	if err != nil {
		return center.Page{}, err
	}
	total, err := p.store.Count(ctx, p.notifications, where)
	if err != nil {
		return center.Page{}, err
	}
	page := center.Page{Items: make([]center.Notification, 0, len(rows)), Total: total, Limit: limit, Offset: offset}
	for _, row := range rows {
		item, err := decode(row)
		if err != nil {
			return center.Page{}, err
		}
		page.Items = append(page.Items, item)
	}
	return page, nil
}

func (p *Provider) GetUnreadCount(ctx context.Context, userID string) (int64, error) {
	return p.store.Count(ctx, p.notifications, append(owner(userID), equal("read", false)))
}

func (p *Provider) MarkRead(ctx context.Context, userID, notificationID string) (bool, error) {
	if !uuid.Valid(notificationID) {
		return false, nil
	}
	result, err := p.store.UpdateMany(ctx, p.notifications, append(owner(userID), equal("id", notificationID)), database.Record{"read": true})
	return result.Affected > 0, err
}

func (p *Provider) MarkAllRead(ctx context.Context, userID string) error {
	_, err := p.store.UpdateMany(ctx, p.notifications, append(owner(userID), equal("read", false)), database.Record{"read": true})
	return err
}

func (p *Provider) Delete(ctx context.Context, userID, notificationID string) (bool, error) {
	if !uuid.Valid(notificationID) {
		return false, nil
	}
	result, err := p.store.DeleteMany(ctx, p.notifications, append(owner(userID), equal("id", notificationID)))
	return result.Affected > 0, err
}

func (p *Provider) GetPreferences(ctx context.Context, userID string) (center.Preferences, error) {
	row, err := p.store.FindOne(ctx, p.preferences, owner(userID))
	if err != nil {
		return center.Preferences{}, err
	}
	if row == nil {
		return center.Preferences{Email: true, Push: true, Channels: make(map[string]bool)}, nil
	}
	channels, _ := resourcewire.DecodeJSON[map[string]bool](row["channels"])
	if channels == nil {
		channels = make(map[string]bool)
	}
	return center.Preferences{Email: resourcewire.Bool(row["email"]), Push: resourcewire.Bool(row["push"]),
		SMS: resourcewire.Bool(row["sms"]), Channels: channels,
	}, nil
}

func (p *Provider) SetPreferences(ctx context.Context, userID string, patch center.PreferencesPatch) error {
	if userID == "" {
		return errors.New("notificationcenter: user ID is required")
	}
	values := database.Record{}
	for field, flag := range map[string]*bool{"email": patch.Email, "push": patch.Push, "sms": patch.SMS} {
		if flag != nil {
			values[field] = *flag
		}
	}
	if patch.Channels != nil {
		encoded, err := resourcewire.JSONText(patch.Channels, false)
		if err != nil {
			return err
		}
		values["channels"] = encoded
	}
	now := p.clock().UTC()
	insert := database.Record{"id": uuid.New(), "user_id": userID, "email": true, "push": true, "sms": false, "channels": "{}"}
	for field, value := range values {
		insert[field] = value
	}
	if p.preferencesCreatedAt {
		insert["created_at"] = now
	}
	if p.preferencesUpdatedAt {
		insert["updated_at"] = now
		if len(values) != 0 {
			values["updated_at"] = now
		}
	}
	for range 3 {
		// A partial patch is one UPDATE, including when a racing request just
		// created the row. The insert never overwrites an existing preference.
		if len(values) != 0 {
			updated, err := p.store.UpdateMany(ctx, p.preferences, owner(userID), values)
			if err != nil || updated.Affected != 0 {
				return err
			}
		}
		_, err := p.store.Create(ctx, p.preferences, insert)
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return err
		}
		if len(values) == 0 {
			return nil
		}
	}
	return errors.New("notificationcenter: preferences changed during update")
}

func owner(userID string) []database.Condition {
	return []database.Condition{equal("user_id", userID)}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func decode(row database.Record) (center.Notification, error) {
	item := center.Notification{ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["user_id"]),
		Read: resourcewire.Bool(row["read"]), CreatedAt: resourcewire.Time(row["created_at"]),
	}
	if item.ID == "" || item.UserID == "" || item.CreatedAt == "" {
		return center.Notification{}, errors.New("notificationcenter: database returned an invalid notification")
	}
	item.Type, _ = row["type"].(string)
	item.Title, _ = row["title"].(string)
	item.Body, _ = row["body"].(string)
	item.Data, _ = resourcewire.DecodeJSON[map[string]any](row["data"])
	return item, nil
}
