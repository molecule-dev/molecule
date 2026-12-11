package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/course"
	deviceresource "github.com/molecule-dev/molecule/go/resources/device"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
)

type object = map[string]any

type store struct {
	db                             database.Pool
	devicesService                 *deviceresource.Service
	comments                       bool
	paymentRecords, paymentMethods bool
}

const userColumns = `"id", "createdAt", "updatedAt", "username", "name", "email", "emailVerified",
	"avatar", "bio", "twoFactorEnabled", "oauthServer", "planKey", "planExpiresAt", "planAutoRenews"`

const deviceColumns = `"id", "createdAt", "updatedAt", "userId", "name",
	"pushPlatform", "pushSubscription", "hasPushSubscription"`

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

var addressSchema = []string{
	`CREATE TABLE IF NOT EXISTS "addresses" (
		"id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
		"label" VARCHAR(100), "recipientName" VARCHAR(255) NOT NULL, "line1" VARCHAR(255) NOT NULL, "line2" VARCHAR(255),
		"city" VARCHAR(255) NOT NULL, "region" VARCHAR(255), "postalCode" VARCHAR(32) NOT NULL, "countryIso" CHAR(2) NOT NULL,
		"phone" VARCHAR(64), "isDefaultShipping" BOOLEAN NOT NULL DEFAULT FALSE, "isDefaultBilling" BOOLEAN NOT NULL DEFAULT FALSE,
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_addresses_user" ON "addresses" ("userId")`,
	`CREATE INDEX IF NOT EXISTS "idx_addresses_user_default_shipping" ON "addresses" ("userId") WHERE "isDefaultShipping" = TRUE`,
	`CREATE INDEX IF NOT EXISTS "idx_addresses_user_default_billing" ON "addresses" ("userId") WHERE "isDefaultBilling" = TRUE`,
}

var followSchema = []string{
	`CREATE TABLE IF NOT EXISTS "follows" (
		"id" UUID PRIMARY KEY NOT NULL, "followerId" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
		"targetType" VARCHAR(255) NOT NULL, "targetId" VARCHAR(255) NOT NULL,
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		UNIQUE ("followerId", "targetType", "targetId")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_follows_target" ON "follows" ("targetType", "targetId")`,
}

func (s store) migrate(ctx context.Context, selected map[Resource]bool, withOAuth bool, access map[string]resource.AccessPolicy) error {
	if !selected[ResourceUser] && !selected[ResourceCourse] {
		return s.db.Ping(ctx)
	}
	var schema []string
	if selected[ResourceUser] {
		schema = slices.Clone(userSchema)
	}
	if selected[ResourceAPIKey] {
		schema = append(schema, apiKeySchema, `CREATE INDEX IF NOT EXISTS "api_keys_userId_index" ON "api_keys" ("user_id")`)
	}
	if selected[ResourceDeviceAuthToken] {
		schema = append(schema, deviceTokenSchema, `CREATE INDEX IF NOT EXISTS "device_auth_tokens_device_created_index" ON "device_auth_tokens" ("device_id", "created_at" DESC)`)
	}
	if dialect, ok := s.db.(database.IndexedTextSQL); ok {
		keys := strings.NewReplacer(
			`"username" TEXT`, `"username" `+dialect.IndexedTextType(255),
			`"email" TEXT`, `"email" `+dialect.IndexedTextType(1023),
			`"oauthServer" TEXT`, `"oauthServer" `+dialect.IndexedTextType(255),
			`"oauthId" TEXT`, `"oauthId" `+dialect.IndexedTextType(2048),
			`"passwordResetToken" TEXT`, `"passwordResetToken" `+dialect.IndexedTextType(128),
			`"hashed_token" TEXT`, `"hashed_token" `+dialect.IndexedTextType(128),
		)
		for i, statement := range schema {
			schema[i] = keys.Replace(statement)
		}
	}
	if selected[ResourceBookmark] {
		schema = append(schema, bookmarkSchema...)
	}
	if selected[ResourceAddress] {
		schema = append(schema, addressSchema...)
	}
	if selected[ResourceArticle] {
		schema = append(schema, articleSchema(s.db)...)
	}
	if selected[ResourceActivityFeed] {
		schema = append(schema, activityFeedSchema(s.db)...)
	}
	if selected[ResourceFollow] {
		schema = append(schema, followSchema...)
	}
	if selected[ResourceFeatureFlag] {
		schema = append(schema, featureFlagSchema...)
	}
	if selected[ResourceTag] {
		schema = append(schema, tagSchema...)
	}
	if selected[ResourceTask] {
		schema = append(schema, taskSchema...)
	}
	if selected[ResourceThread] {
		schema = append(schema, threadSchema...)
	}
	if selected[ResourceMessage] {
		schema = append(schema, directMessageSchema...)
	}
	if selected[ResourceForumThread] {
		schema = append(schema, forumThreadSchema...)
	}
	if selected[ResourceSubscriber] {
		schema = append(schema, subscriberSchema...)
	}
	if selected[ResourceStatusPage] {
		schema = append(schema, statusPageSchema...)
	}
	if selected[ResourceProject] {
		schema = append(schema, projectSchema(s.db)...)
	}
	if selected[ResourceAIConversation] {
		schema = append(schema, conversationSchema...)
	}
	if selected[ResourceReaction] {
		schema = append(schema, reactionSchema(s.db)...)
	}
	if selected[ResourceReputation] {
		schema = append(schema, reputationSchema...)
	}
	if selected[ResourceReview] {
		schema = append(schema, reviewSchema...)
	}
	if selected[ResourceStreak] {
		schema = append(schema, streakSchema...)
	}
	if selected[ResourceWikiPage] {
		schema = append(schema, wikiPageSchema...)
	}
	if selected[ResourceWorkspace] {
		schema = append(schema, workspaceSchema...)
	}
	if selected[ResourceMeeting] {
		schema = append(schema, meetingSchema(s.db)...)
	}
	if selected[ResourceEventType] {
		schema = append(schema, eventTypeSchema...)
	}
	if selected[ResourceBooking] {
		schema = append(schema, bookingSchema...)
	}
	if selected[ResourceRoomType] {
		schema = append(schema, roomTypeSchema...)
	}
	if selected[ResourceProperty] {
		schema = append(schema, propertySchema...)
	}
	if selected[ResourceJournalEntry] {
		schema = append(schema, journalSchema...)
	}
	if selected[ResourceGrade] {
		schema = append(schema, gradeSchema...)
	}
	if selected[ResourceReadings] {
		schema = append(schema, readingsSchema...)
	}
	if selected[ResourceFirmware] {
		schema = append(schema, firmwareSchema...)
	}
	if selected[ResourceMedication] {
		schema = append(schema, medicationSchema(s.db)...)
	}
	if selected[ResourceShare] {
		schema = append(schema, shareSchema(s.db)...)
	}
	if selected[ResourceTemplate] {
		schema = append(schema, templateSchema...)
	}
	if selected[ResourceInvoice] {
		schema = append(schema, invoiceSchema...)
	}
	if selected[ResourceComment] {
		schema = append(schema, commentSchema(s.db)...)
	}
	if selected[ResourceProduct] {
		schema = append(schema, productSchema...)
	}
	if selected[ResourceCart] {
		schema = append(schema, cartSchema(s.db)...)
	}
	if selected[ResourceInventory] {
		schema = append(schema, inventorySchema...)
	}
	if selected[ResourceOrder] {
		schema = append(schema, orderSchema...)
	}
	if selected[ResourcePaymentMethod] {
		schema = append(schema, paymentMethodsSchema...)
	}
	if selected[ResourcePayment] {
		schema = append(schema, paymentRecordSchema...)
	}
	if selected[ResourceVersionHistory] {
		schema = append(schema, versionSchema...)
	}
	if selected[ResourceTrash] {
		schema = append(schema, trashSchema...)
	}
	if selected[ResourceNotificationPreferences] {
		schema = append(schema, notificationPreferencesSchema)
	}
	if withOAuth {
		if dialect, ok := s.db.(database.IndexedTextSQL); ok {
			flow := strings.Replace(oauthSchema[0], `"state_digest" TEXT`, `"state_digest" `+dialect.IndexedTextType(128), 1)
			schema = append(schema, flow, oauthSchema[1])
		} else {
			schema = append(schema, oauthSchema...)
		}
	}
	if provider, ok := s.db.(database.StartupSchema); ok {
		if err := provider.ApplyStartupSchema(ctx, schema); err != nil {
			return err
		}
		schema = nil
	}
	return s.atomic(ctx, func(tx database.Transaction) error {
		for _, sql := range schema {
			if _, err := tx.Exec(ctx, sql); err != nil {
				return err
			}
		}
		if selected[ResourceOrder] {
			if err := migrateOrderPositions(ctx, tx); err != nil {
				return err
			}
		}
		if selected[ResourcePaymentMethod] {
			if err := migratePaymentMethodCustomers(ctx, tx); err != nil {
				return err
			}
		}
		if selected[ResourceProperty] {
			if err := migratePropertyOwners(ctx, tx); err != nil {
				return err
			}
		}
		if selected[ResourceCourse] {
			if err := course.Migrate(ctx, tx); err != nil {
				return err
			}
		}
		if selected[ResourceProject] {
			if err := migrateProjectRegions(ctx, tx); err != nil {
				return err
			}
		}
		if generatedUUIDDefault(s.db) == " DEFAULT gen_random_uuid()" {
			if err := migratePostgreSQLResourceDefaults(ctx, tx, selected); err != nil {
				return err
			}
		}
		if selected[ResourceArticle] {
			return migrateArticles(ctx, tx, selected, access)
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

func generatedUUIDDefault(pool database.Pool) string {
	if generator, ok := pool.(database.UUIDDefaultSQL); ok {
		if expression := generator.UUIDDefaultExpression(); expression != "" {
			return " DEFAULT " + expression
		}
	}
	return ""
}

func migratePostgreSQLResourceDefaults(ctx context.Context, tx database.Transaction, selected map[Resource]bool) error {
	// Older Go writers supplied these columns explicitly. Published writers can
	// also rely on the database to supply values in the shared schema.
	const uuidDefault, timestampDefault = "gen_random_uuid()", "CURRENT_TIMESTAMP"
	for _, field := range []struct {
		resource      Resource
		table, column string
		expression    string
	}{
		{ResourceComment, "comments", "id", uuidDefault},
		{ResourceComment, "comments", "createdAt", timestampDefault},
		{ResourceComment, "comments", "updatedAt", timestampDefault},
		{ResourceActivityFeed, "activities", "id", uuidDefault},
		{ResourceActivityFeed, "activities", "createdAt", timestampDefault},
		{ResourceActivityFeed, "activity_seen_status", "updatedAt", timestampDefault},
		{ResourceForumThread, "forum_threads", "id", uuidDefault},
		{ResourceForumThread, "forum_threads", "last_activity_at", timestampDefault},
		{ResourceForumThread, "forum_threads", "created_at", timestampDefault},
		{ResourceForumThread, "forum_threads", "updated_at", timestampDefault},
		{ResourceForumThread, "forum_replies", "id", uuidDefault},
		{ResourceForumThread, "forum_replies", "created_at", timestampDefault},
		{ResourceForumThread, "forum_replies", "updated_at", timestampDefault},
		{ResourceForumThread, "forum_votes", "id", uuidDefault},
		{ResourceForumThread, "forum_votes", "created_at", timestampDefault},
		{ResourceOrder, "orders", "id", uuidDefault},
		{ResourceOrder, "orders", "createdAt", timestampDefault},
		{ResourceOrder, "orders", "updatedAt", timestampDefault},
		{ResourceOrder, "order_items", "id", uuidDefault},
		{ResourceOrder, "order_events", "id", uuidDefault},
		{ResourceOrder, "order_events", "createdAt", timestampDefault},
		{ResourceThread, "threads", "id", uuidDefault},
		{ResourceThread, "threads", "createdAt", timestampDefault},
		{ResourceThread, "threads", "updatedAt", timestampDefault},
		{ResourceThread, "thread_messages", "id", uuidDefault},
		{ResourceThread, "thread_messages", "createdAt", timestampDefault},
		{ResourceThread, "thread_messages", "updatedAt", timestampDefault},
		{ResourceThread, "thread_read_status", "updatedAt", timestampDefault},
		{ResourceMessage, "message_threads", "id", uuidDefault},
		{ResourceMessage, "message_threads", "createdAt", timestampDefault},
		{ResourceMessage, "message_threads", "updatedAt", timestampDefault},
		{ResourceMessage, "messages", "id", uuidDefault},
		{ResourceMessage, "messages", "createdAt", timestampDefault},
		{ResourcePaymentMethod, "payment_methods", "id", uuidDefault},
		{ResourcePaymentMethod, "payment_methods", "createdAt", timestampDefault},
		{ResourcePaymentMethod, "payment_method_customers", "id", uuidDefault},
		{ResourcePaymentMethod, "payment_method_customers", "createdAt", timestampDefault},
		{ResourcePayment, "payments", "createdAt", timestampDefault},
		{ResourcePayment, "payments", "updatedAt", timestampDefault},
		{ResourceMedication, "medications", "id", uuidDefault},
		{ResourceMedication, "medication_logs", "id", uuidDefault},
	} {
		if !selected[field.resource] {
			continue
		}
		rows, err := tx.Query(ctx, `SELECT format('ALTER TABLE %s ALTER COLUMN %I SET DEFAULT %s', attrelid::regclass, attname, $3::text)
			FROM pg_attribute WHERE attrelid = to_regclass($1::text) AND attname = $2::name AND NOT atthasdef`, field.table, field.column, field.expression)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			continue
		}
		statement, ok := rows.Values[0][0].(string)
		if !ok {
			return errors.New("database did not return SQL for the missing resource default")
		}
		if _, err := tx.Exec(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}

func schemaColumns(ctx context.Context, tx database.Transaction, table string, emptyQuery string) ([]string, error) {
	if inspector, ok := tx.(database.SchemaInspector); ok {
		return inspector.TableColumns(ctx, table)
	}
	rows, err := tx.Query(ctx, emptyQuery)
	if err != nil {
		return nil, err
	}
	columns := make([]string, 0, len(rows.Fields))
	for _, field := range rows.Fields {
		columns = append(columns, field.Name)
	}
	return columns, nil
}

func randomID() string { return uuid.New() }

func isID(text string) bool { return uuid.Valid(text) }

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

type accountInput = userresource.CreateAccountInput

func (s store) createUser(ctx context.Context, id, device, hash string, now time.Time, input accountInput) (object, error) {
	var user object
	err := s.atomic(ctx, func(tx database.Transaction) error {
		if _, err := tx.Exec(ctx, `INSERT INTO "users"
			("id", "createdAt", "updatedAt", "username", "name", "email")
			VALUES ($1, $2, $2, $3, $4, $5)`, id, now, input.Username, input.Name, input.Email); err != nil {
			return err
		}
		var err error
		user, err = readOne(ctx, tx, `SELECT `+userColumns+` FROM "users" WHERE "id" = $1`, id)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO "usersSecrets" ("id", "passwordHash") VALUES ($1, $2)`, id, hash); err != nil {
			return err
		}
		return deviceresource.Insert(ctx, tx, id, device, input.Device, now)
	})
	return user, err
}

func (s store) user(ctx context.Context, id string) (object, error) {
	return readOne(ctx, s.db, `SELECT `+userColumns+` FROM "users" WHERE "id" = $1`, id)
}

func (s store) credentials(ctx context.Context, username, email string) (object, error) {
	return readOne(ctx, s.db, `SELECT u."id", u."twoFactorEnabled", s."passwordHash",
		s."twoFactorSecret", s."lastTwoFactorTimeStep", s."passwordResetToken", s."passwordResetTokenAt" FROM "users" u JOIN "usersSecrets" s ON u."id" = s."id"
		WHERE ($1 <> '' AND u."username" = $1) OR ($2 <> '' AND u."email" = $2) LIMIT 1`, username, email)
}

func (s store) userSecrets(ctx context.Context, id string) (object, error) {
	return readOne(ctx, s.db, `SELECT "passwordHash", "pendingTwoFactorSecret", "twoFactorSecret", "lastTwoFactorTimeStep"
		FROM "usersSecrets" WHERE "id" = $1`, id)
}

func (s store) deleteUser(ctx context.Context, id string) (bool, error) {
	var deleted bool
	var err error
	if !s.comments && !s.paymentRecords && !s.paymentMethods {
		var count int64
		count, err = s.db.Exec(ctx, `DELETE FROM "users" WHERE "id" = $1`, id)
		deleted = err == nil && count > 0
	} else {
		err = s.atomic(ctx, func(tx database.Transaction) error {
			count, err := tx.Exec(ctx, `DELETE FROM "users" WHERE "id" = $1`, id)
			if err != nil {
				return err
			}
			deleted = count > 0
			if s.comments {
				if _, err := tx.Exec(ctx, `DELETE FROM "comments" WHERE "resourceType" IN ('user', 'users') AND "resourceId" = $1`, id); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, `UPDATE "comments" SET "userId" = NULL WHERE "userId" = $1`, id); err != nil {
					return err
				}
			}
			if s.paymentRecords {
				if _, err := tx.Exec(ctx, `DELETE FROM "payments" WHERE "userId" = $1`, id); err != nil {
					return err
				}
			}
			if s.paymentMethods {
				_, err := tx.Exec(ctx, `DELETE FROM "payment_methods" WHERE "userId" = $1`, id)
				return err
			}
			return nil
		})
	}
	if err == nil && deleted {
		s.devicesService.NotifyRevoked(deviceresource.Revocation{UserID: id})
	}
	return deleted, err
}

func (s store) changePassword(ctx context.Context, id, device, oldHash, newHash string) (bool, error) {
	changed := false
	err := s.atomic(ctx, func(tx database.Transaction) error {
		count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordHash" = $1, "passwordResetToken" = NULL,
			"passwordResetTokenAt" = NULL WHERE "id" = $2 AND COALESCE("passwordHash", '') = $3`, newHash, id, oldHash)
		if err != nil || count == 0 {
			return err
		}
		changed = true
		_, err = tx.Exec(ctx, `DELETE FROM "devices" WHERE "userId" = $1 AND "id" <> $2`, id, device)
		return err
	})
	if err == nil && changed {
		s.devicesService.NotifyRevoked(deviceresource.Revocation{UserID: id})
	}
	return changed, err
}

func (s store) activeDevice(ctx context.Context, userID, deviceID string) (bool, error) {
	return s.devicesService.ExistsForUser(ctx, userID, deviceID)
}

func (s store) deleteDevice(ctx context.Context, userID, deviceID string) (bool, error) {
	return s.devicesService.DeleteForUser(ctx, userID, deviceID)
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
	var result object
	err := s.atomic(ctx, func(tx database.Transaction) error {
		var err error
		result, err = updateRecord(ctx, tx, table, columns, id, userID, fields)
		return err
	})
	return result, err
}

func updateRecord(ctx context.Context, tx database.Transaction, table, columns, id, userID string, fields object) (object, error) {
	names := make([]string, 0, len(fields))
	for name := range fields {
		names = append(names, name)
	}
	slices.Sort(names)
	keys := []any{id}
	owned := `"id" = $1`
	if userID != "" {
		owned += ` AND "userId" = $2`
		keys = append(keys, userID)
	}
	args := slices.Clone(keys)
	assignments := make([]string, 0, len(names))
	for _, name := range names {
		args = append(args, fields[name])
		assignments = append(assignments, fmt.Sprintf(`"%s" = $%d`, name, len(args)))
	}
	count, err := tx.Exec(ctx, `UPDATE "`+table+`" SET `+strings.Join(assignments, ", ")+` WHERE `+owned, args...)
	if err != nil || count == 0 {
		return nil, err
	}
	return readOne(ctx, tx, `SELECT `+columns+` FROM "`+table+`" WHERE `+owned, keys...)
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
				AND COALESCE("passwordHash", '') <> ''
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

var errLoginRace = errors.New("app: sign-in credential changed before session creation")

func (s store) newLoginDevice(ctx context.Context, userID, deviceID, device, passwordHash, resetHash, secret string, step int64, now time.Time) (bool, error) {
	err := s.atomic(ctx, func(tx database.Transaction) error {
		if resetHash != "" {
			count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordResetToken" = NULL, "passwordResetTokenAt" = NULL
				WHERE "id" = $1 AND "passwordResetToken" = $2 AND "passwordResetTokenAt" >= $3 AND "passwordResetTokenAt" <= $4`,
				userID, resetHash, now.Add(-resetLifetime), now)
			if err != nil {
				return err
			}
			if count != 1 {
				return errLoginRace
			}
		} else {
			count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordHash" = "passwordHash" WHERE "id" = $1 AND "passwordHash" = $2`,
				userID, passwordHash)
			if err != nil {
				return err
			}
			if count != 1 {
				return errLoginRace
			}
		}
		if secret != "" {
			count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "lastTwoFactorTimeStep" = $1
				WHERE "id" = $2 AND "twoFactorSecret" = $3
				AND ("lastTwoFactorTimeStep" IS NULL OR "lastTwoFactorTimeStep" < $1)`, step, userID, secret)
			if err != nil {
				return err
			}
			if count != 1 {
				return errLoginRace
			}
		} else {
			row, err := readOne(ctx, tx, `SELECT "twoFactorSecret" FROM "usersSecrets" WHERE "id" = $1`, userID)
			if err != nil {
				return err
			}
			if row["twoFactorSecret"] != nil {
				return errLoginRace
			}
		}
		return deviceresource.Insert(ctx, tx, userID, deviceID, device, now)
	})
	if errors.Is(err, errLoginRace) {
		return false, nil
	}
	return err == nil, err
}

var errResetAddressChanged = errors.New("app: password reset address changed")

func (s store) beginPasswordReset(ctx context.Context, email, digest string, now time.Time) (string, error) {
	var id string
	err := s.atomic(ctx, func(tx database.Transaction) error {
		record, err := readOne(ctx, tx, `SELECT "id" FROM "users" WHERE "email" = $1`, email)
		if err != nil || record == nil {
			return err
		}
		id, _ = record["id"].(string)
		count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordResetToken" = $1, "passwordResetTokenAt" = $2 WHERE "id" = $3`, digest, now, id)
		if err != nil {
			return err
		}
		if count != 1 {
			return errResetAddressChanged
		}
		record, err = readOne(ctx, tx, `SELECT "email" FROM "users" WHERE "id" = $1`, id)
		if err != nil {
			return err
		}
		if record["email"] != email {
			return errResetAddressChanged
		}
		return nil
	})
	if errors.Is(err, errResetAddressChanged) {
		return "", nil
	}
	return id, err
}

func (s store) resetUser(ctx context.Context, digest string, now time.Time) (string, error) {
	record, err := readOne(ctx, s.db, `SELECT "id" FROM "usersSecrets" WHERE "passwordResetToken" = $1
		AND "passwordResetTokenAt" >= $2 AND "passwordResetTokenAt" <= $3`, digest, now.Add(-resetLifetime), now)
	if err != nil {
		return "", err
	}
	id, _ := record["id"].(string)
	return id, nil
}

func (s store) resetPassword(ctx context.Context, user, digest, password string, now time.Time) (bool, error) {
	changed := false
	err := s.atomic(ctx, func(tx database.Transaction) error {
		count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordHash" = $1, "passwordResetToken" = NULL,
			"passwordResetTokenAt" = NULL WHERE "id" = $2 AND "passwordResetToken" = $3
			AND "passwordResetTokenAt" >= $4 AND "passwordResetTokenAt" <= $5`, password, user, digest, now.Add(-resetLifetime), now)
		if err != nil || count == 0 {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM "devices" WHERE "userId" = $1`, user)
		changed = err == nil
		return err
	})
	if err == nil && changed {
		s.devicesService.NotifyRevoked(deviceresource.Revocation{UserID: user})
	}
	return changed, err
}

var errUserCredentialsChanged = errors.New("user: credentials changed before the profile update")

func (s store) updateUser(ctx context.Context, id, expectedPassword string, fields object) (object, error) {
	if _, changesEmail := fields["email"]; !changesEmail {
		return s.updateOwned(ctx, "users", userColumns, id, "", fields)
	}
	var record object
	err := s.atomic(ctx, func(tx database.Transaction) error {
		count, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordResetToken" = NULL,
			"passwordResetTokenAt" = NULL WHERE "id" = $1 AND COALESCE("passwordHash", '') = $2`, id, expectedPassword)
		if err != nil {
			return err
		}
		if count == 0 {
			return errUserCredentialsChanged
		}
		record, err = updateRecord(ctx, tx, "users", userColumns, id, "", fields)
		return err
	})
	return record, err
}

var oauthSchema = []string{
	`CREATE TABLE IF NOT EXISTS "oauth_flows" (
		"state_digest" TEXT PRIMARY KEY NOT NULL, "verifier_digest" TEXT NOT NULL, "provider" TEXT NOT NULL,
		"exchange_uri" TEXT NOT NULL, "expires_at" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS "oauth_flows_expires" ON "oauth_flows" ("expires_at")`,
}
