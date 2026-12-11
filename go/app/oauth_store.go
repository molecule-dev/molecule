package app

import (
	"context"
	"errors"
	"net/mail"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
	deviceresource "github.com/molecule-dev/molecule/go/resources/device"
	userresource "github.com/molecule-dev/molecule/go/resources/user"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type oauthLoginOutcome string

const (
	oauthOutcomeExisting oauthLoginOutcome = "existing"
	oauthOutcomeClaimed  oauthLoginOutcome = "claimed"
	oauthOutcomeCreated  oauthLoginOutcome = "created"
)

var (
	errOAuthEmailCollision    = errors.New("app: email is already tied to another account")
	errOAuthTwoFactorRequired = errors.New("app: this OAuth account requires two-factor sign-in")
)

func (s store) createOAuthFlow(ctx context.Context, now time.Time, state, verifier, provider, redirectURI string) error {
	return s.atomic(ctx, func(tx database.Transaction) error {
		if _, err := tx.Exec(ctx, `DELETE FROM "oauth_flows" WHERE "expires_at" <= $1`, now); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO "oauth_flows" ("state_digest", "verifier_digest", "provider", "exchange_uri", "expires_at")
			VALUES ($1, $2, $3, $4, $5)`, flowDigest(state), flowDigest(verifier), provider, redirectURI, now.Add(oauthFlowDuration))
		return err
	})
}

func (s store) consumeOAuthFlow(ctx context.Context, now time.Time, state, verifier, provider string) (string, bool, error) {
	row, err := readOne(ctx, s.db, `DELETE FROM "oauth_flows" WHERE "state_digest" = $1 AND "verifier_digest" = $2
		AND "provider" = $3 AND "expires_at" > $4 RETURNING "exchange_uri"`, flowDigest(state), flowDigest(verifier), provider, now)
	if err != nil || row == nil {
		return "", false, err
	}
	redirectURI, ok := row["exchange_uri"].(string)
	return redirectURI, ok, nil
}

func oauthEmail(input string) *string {
	email := strings.ToLower(strings.TrimSpace(input))
	parsed, err := mail.ParseAddress(email)
	if err != nil || parsed.Address != email || !validation.IsEmail(email, false) || len(email) > 1023 {
		return nil
	}
	return &email
}

func oauthName(input string, email *string) *string {
	if input == "" && email != nil {
		input, _, _ = strings.Cut(*email, "@")
	}
	return oauthText(input, 255)
}

func oauthText(input string, count int) *string {
	input = strings.TrimSpace(strings.ReplaceAll(input, "\x00", ""))
	if input == "" {
		return nil
	}
	value, _ := wiretext.Prefix(input, count)
	return &value
}

func oauthProfileJSON(profile oauth.User) *string {
	value := profile.ProfileData.JSON()
	if value == "" {
		return nil
	}
	return &value
}

func oauthUsername(user oauth.User, id string) string {
	handle, _, _ := strings.Cut(user.Username, "@")
	for _, value := range []string{handle, user.Subject} {
		candidate := strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.' {
				return r
			}
			return -1
		}, value)
		candidate = strings.TrimLeft(candidate, "-_ .")
		candidate = candidate[:min(255, len(candidate))]
		if userresource.ValidUsername(candidate) {
			return candidate
		}
	}
	return "user" + id[:8]
}

func (s store) needsOAuthAvatar(ctx context.Context, server, subject string) bool {
	row, err := readOne(ctx, s.db, `SELECT "avatar" FROM "users" WHERE "oauthServer" = $1 AND "oauthId" = $2`, server, subject)
	avatar, _ := row["avatar"].(string)
	return err == nil && avatar == ""
}

func (s store) oauthLogin(ctx context.Context, server string, profile oauth.User, avatar *string, deviceID, deviceName string, now time.Time, revokeAPI bool) (object, oauthLoginOutcome, error) {
	email := oauthEmail(profile.Email)
	verified := email != nil && profile.EmailVerified
	name, bio := oauthName(profile.Name, email), oauthText(profile.Bio, userresource.MaxBioLength)
	var user object
	outcome := oauthOutcomeExisting
	err := s.atomic(ctx, func(tx database.Transaction) error {
		var err error
		user, err = oauthExistingUser(ctx, tx, server, profile, email, verified, name, bio, avatar, now)
		if err != nil {
			return err
		}
		if user == nil && email != nil && verified {
			user, err = oauthClaimEmail(ctx, tx, server, profile, *email, name, bio, avatar, now, revokeAPI)
			if err != nil {
				return err
			}
			if user != nil {
				outcome = oauthOutcomeClaimed
			}
		}
		if user == nil {
			var created bool
			user, created, err = oauthCreateUser(ctx, tx, server, profile, email, verified, name, bio, avatar, now)
			if err != nil {
				return err
			}
			if created {
				outcome = oauthOutcomeCreated
			}
		}
		// Enforce two-factor policy in the transaction that creates the device.
		if user["twoFactorEnabled"] == true {
			return errOAuthTwoFactorRequired
		}
		userID, _ := user["id"].(string)
		if !isID(userID) {
			return errors.New("app: OAuth account storage returned an invalid identifier")
		}
		return deviceresource.Insert(ctx, tx, userID, deviceID, deviceName, now)
	})
	if err == nil && outcome == oauthOutcomeClaimed {
		id, _ := user["id"].(string)
		s.devicesService.NotifyRevoked(deviceresource.Revocation{UserID: id})
	}
	return user, outcome, err
}

func oauthExistingUser(ctx context.Context, tx database.Executor, server string, profile oauth.User, email *string, verified bool, name, bio, avatar *string, now time.Time) (object, error) {
	return readOne(ctx, tx, `UPDATE "users" AS account SET
		"name" = COALESCE(NULLIF(account."name", ''), $3), "bio" = COALESCE(NULLIF(account."bio", ''), $4), "updatedAt" = $5,
		"avatar" = COALESCE(NULLIF(account."avatar", ''), $8), "oauthData" = COALESCE($9, account."oauthData"),
		"email" = CASE WHEN $7 AND account."email" IS NULL AND NOT EXISTS (SELECT 1 FROM "users" WHERE "email" = $6) THEN $6 ELSE account."email" END,
		"emailVerified" = CASE WHEN $7 AND (account."email" = $6 OR (account."email" IS NULL AND NOT EXISTS (SELECT 1 FROM "users" WHERE "email" = $6))) THEN TRUE ELSE account."emailVerified" END
		WHERE account."oauthServer" = $1 AND account."oauthId" = $2 RETURNING `+userColumns, server, profile.Subject, name, bio, now, email, verified, avatar, oauthProfileJSON(profile))
}

func oauthClaimEmail(ctx context.Context, tx database.Executor, server string, profile oauth.User, email string, name, bio, avatar *string, now time.Time, revokeAPI bool) (object, error) {
	user, err := readOne(ctx, tx, `UPDATE "users" SET "oauthServer" = $1, "oauthId" = $2, "emailVerified" = TRUE,
		"twoFactorEnabled" = FALSE, "name" = COALESCE(NULLIF("name", ''), $4), "bio" = COALESCE(NULLIF("bio", ''), $5), "updatedAt" = $6,
		"avatar" = COALESCE(NULLIF("avatar", ''), $7), "oauthData" = $8
		WHERE "email" = $3 AND "emailVerified" = FALSE RETURNING `+userColumns, server, profile.Subject, email, name, bio, now, avatar, oauthProfileJSON(profile))
	if err != nil || user == nil {
		return user, err
	}
	id, _ := user["id"].(string)
	if _, err := tx.Exec(ctx, `UPDATE "usersSecrets" SET "passwordHash" = NULL, "passwordResetToken" = NULL,
		"passwordResetTokenAt" = NULL, "pendingTwoFactorSecret" = NULL, "twoFactorSecret" = NULL, "lastTwoFactorTimeStep" = NULL WHERE "id" = $1`, id); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM "devices" WHERE "userId" = $1`, id); err != nil {
		return nil, err
	}
	if revokeAPI {
		if _, err := tx.Exec(ctx, `UPDATE "api_keys" SET "revoked_at" = $1 WHERE "user_id" = $2 AND "revoked_at" IS NULL`, now, id); err != nil {
			return nil, err
		}
	}
	return user, nil
}

func oauthCreateUser(ctx context.Context, tx database.Executor, server string, profile oauth.User, email *string, verified bool, name, bio, avatar *string, now time.Time) (object, bool, error) {
	id := randomID()
	base := oauthUsername(profile, id)
	for attempt := range 21 {
		username := base
		if attempt > 0 {
			suffix := strconv.Itoa(attempt + 1)
			if attempt > 10 {
				suffix = id[:8] + strconv.Itoa(attempt)
			}
			username = base[:min(len(base), 255-len(suffix))] + suffix
		}
		user, err := readOne(ctx, tx, `INSERT INTO "users" ("id", "createdAt", "updatedAt", "username", "name", "email", "emailVerified", "bio", "oauthServer", "oauthId", "avatar", "oauthData")
			VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING RETURNING `+userColumns,
			id, now, username, name, email, verified, bio, server, profile.Subject, avatar, oauthProfileJSON(profile))
		if err != nil {
			return nil, false, err
		}
		if user != nil {
			_, err = tx.Exec(ctx, `INSERT INTO "usersSecrets" ("id") VALUES ($1)`, id)
			return user, true, err
		}
		user, err = oauthExistingUser(ctx, tx, server, profile, email, verified, name, bio, avatar, now)
		if err != nil || user != nil {
			return user, false, err
		}
		if email != nil {
			existing, err := readOne(ctx, tx, `SELECT "id" FROM "users" WHERE "email" = $1`, email)
			if err != nil {
				return nil, false, err
			}
			if existing != nil {
				return nil, false, errOAuthEmailCollision
			}
		}
	}
	return nil, false, errors.New("app: OAuth username attempts exhausted")
}
