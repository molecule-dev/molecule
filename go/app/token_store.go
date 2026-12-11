package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/secrettoken"
)

type tokenStore struct {
	store        store
	table, owner string
	device       bool
}

var _ secrettoken.Repository = tokenStore{}

func apiKeyStore(s store) tokenStore {
	return tokenStore{store: s, table: "api_keys", owner: "user_id"}
}
func deviceTokenStore(s store) tokenStore {
	return tokenStore{store: s, table: "device_auth_tokens", owner: "device_id", device: true}
}

func (s tokenStore) fields() string {
	fields := `"id", "created_at", "` + s.owner + `" AS "owner_id", "hashed_token", "masked", "scopes", "last_used_at",
		"expires_at", "revoked_at", "version"`
	if s.device {
		return fields + `, "last_used_ip"`
	}
	return fields + `, "name"`
}

func (s tokenStore) Insert(ctx context.Context, value secrettoken.Token) (secrettoken.Token, error) {
	var result secrettoken.Token
	err := s.store.atomic(ctx, func(tx database.Transaction) error {
		var err error
		result, err = s.insert(ctx, tx, value)
		return err
	})
	return result, err
}

func (s tokenStore) insert(ctx context.Context, db database.Executor, value secrettoken.Token) (secrettoken.Token, error) {
	encoded, err := json.Marshal(value.Scopes)
	if err != nil {
		return secrettoken.Token{}, err
	}
	columns := `"id", "created_at", "` + s.owner + `", "hashed_token", "masked", "scopes", "expires_at", "version"`
	values := []string{"$1", "$2", "$3", "$4", "$5", "$6", "$7", "$8"}
	parameters := []any{value.ID, value.CreatedAt, value.OwnerID, value.Digest, value.Masked, string(encoded), value.ExpiresAt, value.Version}
	if !s.device {
		columns += `, "name"`
		values = append(values, "$9")
		parameters = append(parameters, value.Name)
	}
	statement := `INSERT INTO "` + s.table + `" (` + columns + `) VALUES (` + strings.Join(values, ",") + `)`
	if _, err := db.Exec(ctx, statement, parameters...); err != nil {
		return secrettoken.Token{}, err
	}
	row, err := readOne(ctx, db, `SELECT `+s.fields()+` FROM "`+s.table+`" WHERE "id" = $1`, value.ID)
	if err != nil {
		return secrettoken.Token{}, err
	}
	return decodeToken(row)
}

func (s tokenStore) ByDigest(ctx context.Context, digest string) (secrettoken.Token, bool, error) {
	row, err := readOne(ctx, s.store.db, `SELECT `+s.fields()+` FROM "`+s.table+`" WHERE "hashed_token" = $1`, digest)
	if err != nil || row == nil {
		return secrettoken.Token{}, false, err
	}
	token, err := decodeToken(row)
	return token, err == nil, err
}

func (s tokenStore) List(ctx context.Context, owner string) ([]secrettoken.Token, error) {
	if !isID(owner) {
		return nil, errors.New("app: invalid credential owner")
	}
	statement := `SELECT ` + s.fields() + ` FROM "` + s.table + `" WHERE "` + s.owner + `" = $1`
	limit := ""
	if !s.device {
		statement += ` AND "revoked_at" IS NULL`
		limit = " LIMIT 500"
	}
	rows, err := readRows(ctx, s.store.db, statement+` ORDER BY "created_at" DESC, "id" ASC`+limit, owner)
	if err != nil {
		return nil, err
	}
	values := make([]secrettoken.Token, len(rows))
	for i, row := range rows {
		values[i], err = decodeToken(row)
		if err != nil {
			return nil, err
		}
	}
	return values, nil
}

func (s tokenStore) Revoke(ctx context.Context, owner, id string, now time.Time) (bool, error) {
	if !isID(id) || !isID(owner) {
		return false, nil
	}
	count, err := s.store.db.Exec(ctx, `UPDATE "`+s.table+`" SET "revoked_at" = $1
		WHERE "id" = $2 AND "`+s.owner+`" = $3 AND "revoked_at" IS NULL`, now, id, owner)
	return count == 1, err
}

func (s tokenStore) Rotate(ctx context.Context, owner, id string, next secrettoken.Token) (secrettoken.Token, bool, error) {
	if !isID(id) || !isID(owner) {
		return secrettoken.Token{}, false, nil
	}
	var result secrettoken.Token
	succeeded := false
	err := s.store.atomic(ctx, func(tx database.Transaction) error {
		count, err := tx.Exec(ctx, `UPDATE "`+s.table+`" SET "revoked_at" = $1
			WHERE "id" = $2 AND "`+s.owner+`" = $3 AND "revoked_at" IS NULL
			AND ("expires_at" IS NULL OR "expires_at" > $1)`, next.CreatedAt, id, owner)
		if err != nil || count == 0 {
			return err
		}
		row, err := readOne(ctx, tx, `SELECT `+s.fields()+` FROM "`+s.table+`" WHERE "id" = $1`, id)
		if err != nil {
			return err
		}
		previous, err := decodeToken(row)
		if err != nil {
			return err
		}
		next.OwnerID, next.Name, next.Scopes, next.ExpiresAt = previous.OwnerID, previous.Name, previous.Scopes, previous.ExpiresAt
		result, err = s.insert(ctx, tx, next)
		succeeded = err == nil
		return err
	})
	return result, succeeded, err
}

func (s tokenStore) RecordUse(ctx context.Context, id, ip string, now time.Time) error {
	if !isID(id) {
		return errors.New("app: invalid credential identifier")
	}
	query := `UPDATE "` + s.table + `" SET "last_used_at" = $1`
	values := []any{now, id}
	if s.device && ip != "" {
		query += `, "last_used_ip" = $3`
		values = append(values, ip)
	}
	_, err := s.store.db.Exec(ctx, query+` WHERE "id" = $2 AND "revoked_at" IS NULL`, values...)
	return err
}

func decodeToken(row object) (secrettoken.Token, error) {
	var value secrettoken.Token
	value.ID, _ = row["id"].(string)
	value.OwnerID, _ = row["owner_id"].(string)
	value.Digest, _ = row["hashed_token"].(string)
	if value.ID == "" || value.OwnerID == "" || value.Digest == "" {
		return value, errors.New("app: incomplete credential record")
	}
	value.Name, _ = row["name"].(string)
	value.Masked, _ = row["masked"].(string)
	value.LastUsedIP, _ = row["last_used_ip"].(string)
	items, _ := row["scopes"].([]any)
	for _, item := range items {
		if scope, ok := item.(string); ok {
			value.Scopes = append(value.Scopes, scope)
		}
	}
	if value.Scopes == nil {
		value.Scopes = []string{}
	}
	switch version := row["version"].(type) {
	case int64:
		value.Version = int(version)
	case int32:
		value.Version = int(version)
	}
	created, err := tokenTime(row["created_at"])
	if err != nil || created == nil {
		return value, errors.New("app: invalid credential creation timestamp")
	}
	value.CreatedAt = *created
	for field, target := range map[string]**time.Time{
		"expires_at": &value.ExpiresAt, "revoked_at": &value.RevokedAt, "last_used_at": &value.LastUsedAt,
	} {
		*target, err = tokenTime(row[field])
		if err != nil {
			return value, err
		}
	}
	return value, nil
}

func tokenTime(value any) (*time.Time, error) {
	if value == nil {
		return nil, nil
	}
	switch date := value.(type) {
	case string:
		parsed, err := time.Parse(time.RFC3339Nano, date)
		if err != nil {
			return nil, errors.New("app: invalid credential timestamp")
		}
		return &parsed, nil
	case time.Time:
		return &date, nil
	default:
		return nil, errors.New("app: invalid credential timestamp type")
	}
}
