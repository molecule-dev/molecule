package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type object = map[string]any

type store struct{ db database.Pool }

const userColumns = `"id", "createdAt", "updatedAt", "username", "name", "email", "emailVerified",
	"avatar", "bio", "twoFactorEnabled", "oauthServer", "planKey", "planExpiresAt", "planAutoRenews"`

const deviceColumns = `"id", "createdAt", "updatedAt", "userId", "name",
	"pushPlatform", "pushSubscription", "hasPushSubscription"`

const keyColumns = `"id", "created_at", "user_id", "name", "masked", "scopes", "last_used_at", "expires_at", "revoked_at", "version"`

var userSchema = []string{
	`CREATE TABLE IF NOT EXISTS "users" (
		"id" UUID PRIMARY KEY NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		"username" TEXT UNIQUE, "name" TEXT, "email" TEXT UNIQUE, "emailVerified" BOOLEAN NOT NULL DEFAULT FALSE,
		"avatar" TEXT, "bio" TEXT, "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT FALSE,
		"oauthServer" TEXT, "oauthId" TEXT, "oauthData" TEXT, "planKey" TEXT, "planExpiresAt" TIMESTAMPTZ,
		"planAutoRenews" BOOLEAN NOT NULL DEFAULT FALSE, UNIQUE ("oauthServer", "oauthId")
	)`,
	`CREATE TABLE IF NOT EXISTS "usersSecrets" (
		"id" UUID PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
		"passwordHash" TEXT, "passwordResetToken" TEXT UNIQUE, "passwordResetTokenAt" TIMESTAMPTZ,
		"pendingTwoFactorSecret" TEXT, "twoFactorSecret" TEXT, "lastTwoFactorTimeStep" BIGINT
	)`,
	`CREATE TABLE IF NOT EXISTS "devices" (
		"id" UUID PRIMARY KEY NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		"userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE, "name" TEXT,
		"pushPlatform" TEXT, "pushSubscription" TEXT, "hasPushSubscription" BOOLEAN
	)`,
	`CREATE INDEX IF NOT EXISTS "devices_userId_createdAt_index" ON "devices" ("userId", "createdAt")`,
	`CREATE INDEX IF NOT EXISTS "devices_userId_updatedAt_index" ON "devices" ("userId", "updatedAt")`,
}

const apiKeySchema = `CREATE TABLE IF NOT EXISTS "api_keys" (
	"id" UUID PRIMARY KEY NOT NULL, "created_at" TIMESTAMPTZ NOT NULL,
	"user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE, "name" TEXT NOT NULL,
	"hashed_token" TEXT UNIQUE NOT NULL, "masked" TEXT NOT NULL, "scopes" TEXT NOT NULL,
	"last_used_at" TIMESTAMPTZ, "expires_at" TIMESTAMPTZ, "revoked_at" TIMESTAMPTZ, "version" INTEGER NOT NULL
)`

const deviceTokenSchema = `CREATE TABLE IF NOT EXISTS "device_auth_tokens" (
	"id" UUID PRIMARY KEY NOT NULL, "created_at" TIMESTAMPTZ NOT NULL,
	"device_id" UUID NOT NULL REFERENCES "devices"("id") ON DELETE CASCADE,
	"hashed_token" TEXT UNIQUE NOT NULL, "masked" TEXT NOT NULL, "scopes" TEXT NOT NULL,
	"last_used_at" TIMESTAMPTZ, "last_used_ip" TEXT, "expires_at" TIMESTAMPTZ, "revoked_at" TIMESTAMPTZ,
	"version" INTEGER NOT NULL
)`

var bookmarkSchema = []string{
	`CREATE TABLE IF NOT EXISTS "bookmarks" (
		"id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
		"resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL, "folder" VARCHAR(255),
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		UNIQUE ("userId", "resourceType", "resourceId")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_bookmarks_user_created" ON "bookmarks" ("userId", "createdAt" DESC)`,
	`CREATE INDEX IF NOT EXISTS "idx_bookmarks_resource" ON "bookmarks" ("resourceType", "resourceId")`,
	`CREATE INDEX IF NOT EXISTS "idx_bookmarks_folder" ON "bookmarks" ("userId", "folder")`,
}

func (s store) migrate(ctx context.Context, selected map[Resource]bool) error {
	if !selected[ResourceUser] {
		return s.db.Ping(ctx)
	}
	schema := slices.Clone(userSchema)
	if selected[ResourceAPIKey] {
		schema = append(schema, apiKeySchema, `CREATE INDEX IF NOT EXISTS "api_keys_userId_index" ON "api_keys" ("user_id")`)
	}
	if selected[ResourceDeviceAuthToken] {
		schema = append(schema, deviceTokenSchema, `CREATE INDEX IF NOT EXISTS "device_auth_tokens_device_created_index" ON "device_auth_tokens" ("device_id", "created_at" DESC)`)
	}
	if selected[ResourceBookmark] {
		schema = append(schema, bookmarkSchema...)
	}
	return s.atomic(ctx, func(tx database.Transaction) error {
		for _, sql := range schema {
			if _, err := tx.Exec(ctx, sql); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s store) atomic(ctx context.Context, fn func(database.Transaction) error) (err error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, tx.Close()) }()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func randomID() string { return uuid.New() }

func isID(text string) bool {
	if len(text) != 36 || text[8] != '-' || text[13] != '-' || text[18] != '-' || text[23] != '-' {
		return false
	}
	compact := text[:8] + text[9:13] + text[14:18] + text[19:23] + text[24:]
	_, err := hex.DecodeString(compact)
	return err == nil
}

func readRows(ctx context.Context, db database.Executor, sql string, args ...any) ([]object, error) {
	rows, err := db.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	items := make([]object, 0, len(rows.Values))
	for _, row := range rows.Values {
		item := make(object, len(rows.Fields))
		for i, field := range rows.Fields {
			value := row[i]
			switch native := value.(type) {
			case [16]byte:
				value = uuid.Format(native)
			case time.Time:
				value = native.UTC().Format("2006-01-02T15:04:05.000Z")
			case []byte:
				value = string(native)
			}
			switch field.Name {
			case "emailVerified", "twoFactorEnabled", "planAutoRenews", "hasPushSubscription":
				if number, ok := value.(int64); ok {
					value = number != 0
				}
			case "pushSubscription", "scopes":
				if text, ok := value.(string); ok {
					if err := json.Unmarshal([]byte(text), &value); err != nil {
						return nil, fmt.Errorf("app: invalid stored JSON in %s", field.Name)
					}
				}
			}
			item[field.Name] = value
		}
		items = append(items, item)
	}
	return items, nil
}

func readOne(ctx context.Context, db database.Executor, sql string, args ...any) (object, error) {
	items, err := readRows(ctx, db, sql, args...)
	if len(items) == 0 || err != nil {
		return nil, err
	}
	return items[0], nil
}

type accountInput struct {
	Username *string `json:"username"`
	Name     *string `json:"name"`
	Email    *string `json:"email"`
	Password string  `json:"password"`
	Device   string  `json:"deviceName"`
}

func (s store) createUser(ctx context.Context, id, device, hash string, now time.Time, input accountInput) (object, error) {
	var user object
	err := s.atomic(ctx, func(tx database.Transaction) error {
		var err error
		user, err = readOne(ctx, tx, `INSERT INTO "users"
			("id", "createdAt", "updatedAt", "username", "name", "email")
			VALUES ($1, $2, $2, $3, $4, $5) RETURNING `+userColumns,
			id, now, input.Username, input.Name, input.Email)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO "usersSecrets" ("id", "passwordHash") VALUES ($1, $2)`, id, hash); err != nil {
			return err
		}
		return addDevice(ctx, tx, id, device, input.Device, now)
	})
	return user, err
}

func (s store) user(ctx context.Context, id string) (object, error) {
	return readOne(ctx, s.db, `SELECT `+userColumns+` FROM "users" WHERE "id" = $1`, id)
}

func (s store) credentials(ctx context.Context, username, email string) (object, error) {
	return readOne(ctx, s.db, `SELECT u."id", u."twoFactorEnabled", s."passwordHash",
		s."twoFactorSecret", s."lastTwoFactorTimeStep" FROM "users" u JOIN "usersSecrets" s ON u."id" = s."id"
		WHERE ($1 <> '' AND u."username" = $1) OR ($2 <> '' AND u."email" = $2) LIMIT 1`, username, email)
}

func (s store) userSecrets(ctx context.Context, id string) (object, error) {
	return readOne(ctx, s.db, `SELECT "passwordHash", "pendingTwoFactorSecret", "twoFactorSecret", "lastTwoFactorTimeStep"
		FROM "usersSecrets" WHERE "id" = $1`, id)
}

func (s store) deleteUser(ctx context.Context, id string) error {
	_, err := s.db.Exec(ctx, `DELETE FROM "users" WHERE "id" = $1`, id)
	return err
}

func (s store) changePassword(ctx context.Context, id, device, oldHash, newHash string) (bool, error) {
	changed := false
	err := s.atomic(ctx, func(tx database.Transaction) error {
		count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordHash" = $1, "passwordResetToken" = NULL,
			"passwordResetTokenAt" = NULL WHERE "id" = $2 AND "passwordHash" = $3`, newHash, id, oldHash)
		if err != nil || count == 0 {
			return err
		}
		changed = true
		_, err = tx.Exec(ctx, `DELETE FROM "devices" WHERE "userId" = $1 AND "id" <> $2`, id, device)
		return err
	})
	return changed, err
}

func addDevice(ctx context.Context, db database.Executor, userID, deviceID, name string, now time.Time) error {
	if name == "" {
		name = "Unknown"
	}
	_, err := db.Exec(ctx, `INSERT INTO "devices" ("id", "createdAt", "updatedAt", "userId", "name")
		VALUES ($1, $2, $2, $3, $4)`, deviceID, now, userID, name)
	return err
}

func (s store) activeDevice(ctx context.Context, userID, deviceID string) (bool, error) {
	if !isID(userID) || !isID(deviceID) {
		return false, nil
	}
	row, err := readOne(ctx, s.db, `SELECT "id" FROM "devices" WHERE "id" = $1 AND "userId" = $2`, deviceID, userID)
	return row != nil, err
}

func (s store) deleteDevice(ctx context.Context, userID, deviceID string) (bool, error) {
	count, err := s.db.Exec(ctx, `DELETE FROM "devices" WHERE "id" = $1 AND "userId" = $2`, deviceID, userID)
	return count != 0, err
}

func (s store) device(ctx context.Context, userID, deviceID string) (object, error) {
	if !isID(deviceID) {
		return nil, nil
	}
	return readOne(ctx, s.db, `SELECT `+deviceColumns+` FROM "devices" WHERE "id" = $1 AND "userId" = $2`, deviceID, userID)
}

func (s store) devices(ctx context.Context, userID, orderBy, direction string, limit int, filters []dateFilter) ([]object, error) {
	args := []any{userID}
	sql := `SELECT ` + deviceColumns + ` FROM "devices" WHERE "userId" = $1`
	for _, filter := range filters {
		args = append(args, filter.value)
		sql += fmt.Sprintf(` AND "%s" %s $%d`, filter.field, filter.operator, len(args))
	}
	args = append(args, limit)
	sql += fmt.Sprintf(` ORDER BY "%s" %s, "id" ASC LIMIT $%d`, orderBy, direction, len(args))
	return readRows(ctx, s.db, sql, args...)
}

type dateFilter struct {
	field, operator string
	value           time.Time
}

// updateOwned generates SQL from a closed set of column names supplied by the
// application. Request fields and values are never used as SQL syntax.
func (s store) updateOwned(ctx context.Context, table, columns, id, userID string, fields object) (object, error) {
	names := make([]string, 0, len(fields))
	for name := range fields {
		names = append(names, name)
	}
	slices.Sort(names)
	args := []any{id}
	owned := `"id" = $1`
	if userID != "" {
		owned += ` AND "userId" = $2`
		args = append(args, userID)
	}
	assignments := make([]string, 0, len(names))
	for _, name := range names {
		args = append(args, fields[name])
		assignments = append(assignments, fmt.Sprintf(`"%s" = $%d`, name, len(args)))
	}
	sql := `UPDATE "` + table + `" SET ` + strings.Join(assignments, ", ") + ` WHERE ` + owned + ` RETURNING ` + columns
	return readOne(ctx, s.db, sql, args...)
}

func (s store) setPendingTOTP(ctx context.Context, userID, secret string) error {
	_, err := s.db.Exec(ctx, `UPDATE "usersSecrets" SET "pendingTwoFactorSecret" = $1 WHERE "id" = $2`, secret, userID)
	return err
}

func (s store) changeTOTP(ctx context.Context, userID, secret string, step int64, enabled bool, now time.Time) (bool, error) {
	changed := false
	err := s.atomic(ctx, func(tx database.Transaction) error {
		query := `UPDATE "usersSecrets" SET "twoFactorSecret" = NULL, "lastTwoFactorTimeStep" = $1,
			"pendingTwoFactorSecret" = NULL WHERE "id" = $2 AND "twoFactorSecret" = $3
			AND ("lastTwoFactorTimeStep" IS NULL OR "lastTwoFactorTimeStep" < $1)`
		if enabled {
			query = `UPDATE "usersSecrets" SET "twoFactorSecret" = $3, "pendingTwoFactorSecret" = NULL,
				"lastTwoFactorTimeStep" = $1 WHERE "id" = $2 AND "pendingTwoFactorSecret" = $3
				AND ("lastTwoFactorTimeStep" IS NULL OR "lastTwoFactorTimeStep" < $1)`
		}
		count, err := tx.Exec(ctx, query, step, userID, secret)
		if err != nil || count == 0 {
			return err
		}
		changed = true
		_, err = tx.Exec(ctx, `UPDATE "users" SET "twoFactorEnabled" = $1, "updatedAt" = $2 WHERE "id" = $3`, enabled, now, userID)
		return err
	})
	return changed, err
}

func (s store) newLoginDevice(ctx context.Context, userID, deviceID, device, secret string, step int64, now time.Time) (bool, error) {
	created := false
	err := s.atomic(ctx, func(tx database.Transaction) error {
		if secret != "" {
			count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "lastTwoFactorTimeStep" = $1
				WHERE "id" = $2 AND "twoFactorSecret" = $3
				AND ("lastTwoFactorTimeStep" IS NULL OR "lastTwoFactorTimeStep" < $1)`, step, userID, secret)
			if err != nil || count == 0 {
				return err
			}
		}
		if err := addDevice(ctx, tx, userID, deviceID, device, now); err != nil {
			return err
		}
		created = true
		return nil
	})
	return created, err
}

func (s store) saveKey(ctx context.Context, userID, name, token string, scopes []string, now time.Time) (object, error) {
	hash := sha256.Sum256([]byte(token))
	encoded, err := json.Marshal(scopes)
	if err != nil {
		return nil, err
	}
	return readOne(ctx, s.db, `INSERT INTO "api_keys" ("id", "created_at", "user_id", "name", "hashed_token", "masked", "scopes", "version")
		VALUES ($1, $2, $3, $4, $5, $6, $7, 1) RETURNING `+keyColumns,
		randomID(), now, userID, name, hex.EncodeToString(hash[:]), token[:3]+"…"+token[len(token)-4:], string(encoded))
}

func (s store) keys(ctx context.Context, userID string) ([]object, error) {
	return readRows(ctx, s.db, `SELECT `+keyColumns+` FROM "api_keys" WHERE "user_id" = $1
		AND "revoked_at" IS NULL ORDER BY "created_at" DESC, "id" ASC LIMIT 500`, userID)
}

func (s store) revokeKey(ctx context.Context, userID, id string, now time.Time) (bool, error) {
	count, err := s.db.Exec(ctx, `UPDATE "api_keys" SET "revoked_at" = $1 WHERE "id" = $2 AND "user_id" = $3 AND "revoked_at" IS NULL`,
		now, id, userID)
	return count > 0, err
}
