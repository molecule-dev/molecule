package user

import (
	"context"
	"encoding/json"
	"errors"
	"net/mail"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// ProvisionProps covers the safe columns accepted when provisioning a user
// (matching TS ProvisionUserProps = Omit<Props, 'id' | 'createdAt' | 'updatedAt'> & Record<string, unknown>).
type ProvisionProps struct {
	Username         *string        `json:"username,omitempty"`
	Email            *string        `json:"email,omitempty"`
	Name             *string        `json:"name,omitempty"`
	EmailVerified    *bool          `json:"emailVerified,omitempty"`
	Bio              *string        `json:"bio,omitempty"`
	Avatar           *string        `json:"avatar,omitempty"`
	TwoFactorEnabled *bool          `json:"twoFactorEnabled,omitempty"`
	OAuthServer      *string        `json:"oauthServer,omitempty"`
	OAuthID          *string        `json:"oauthId,omitempty"`
	OAuthData        map[string]any `json:"oauthData,omitempty"`
	PlanKey          *string        `json:"planKey,omitempty"`
	PlanExpiresAt    *string        `json:"planExpiresAt,omitempty"`
	PlanAutoRenews   *bool          `json:"planAutoRenews,omitempty"`
	// Extra carries optional app-defined columns for custom schemas.
	// Sensitive columns and server-controlled fields (id, createdAt, updatedAt) are always ignored.
	Extra map[string]any `json:"-"`
}

type ProvisionInput struct {
	Props      ProvisionProps
	Password   *string
	CompleteID string
}

func (ProvisionInput) String() string     { return "User provisioning input" }
func (i ProvisionInput) GoString() string { return i.String() }

type ProvisionRecovery struct {
	ID               string `json:"id"`
	PasswordRequired bool   `json:"passwordRequired"`
}

type ProvisionResult struct {
	Status      string             `json:"status"`
	ID          string             `json:"id,omitempty"`
	Props       *Account           `json:"props,omitempty"`
	HasPassword *bool              `json:"hasPassword,omitempty"`
	Reason      string             `json:"reason,omitempty"`
	ErrorKey    string             `json:"errorKey,omitempty"`
	Error       string             `json:"error,omitempty"`
	Recovery    *ProvisionRecovery `json:"recovery,omitempty"`
}

type ProvisionConfig struct {
	Table        string
	Clock        func() time.Time
	OAuthServers []string
	PlanKeys     []string
	Validate     func(database.Record) (database.Record, []validation.Issue)
}

type Provisioner struct {
	store     database.DataStore
	passwords password.Provider
	config    ProvisionConfig
}

var tableName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,54}$`)
var usernameFormat = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$`)

func ValidUsername(value string) bool { return usernameFormat.MatchString(value) }

func NewProvisioner(store database.DataStore, passwords password.Provider, config ProvisionConfig) (*Provisioner, error) {
	if config.Table == "" {
		config.Table = Table
	}
	if store == nil || !tableName.MatchString(config.Table) {
		return nil, errors.New("user: provisioning requires a database store and valid table")
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	config.OAuthServers = slices.Clone(config.OAuthServers)
	config.PlanKeys = slices.Clone(config.PlanKeys)
	return &Provisioner{store: store, passwords: passwords, config: config}, nil
}

func rejectedProvision(reason, key, message string) ProvisionResult {
	return ProvisionResult{Status: "failed", Reason: reason, ErrorKey: key, Error: message}
}

func provisionLookupFailure(id string) ProvisionResult {
	result := rejectedProvision("lookupFailed", "user.error.failedToReadUser", "Could not read the user.")
	result.ID = id
	return result
}

func provisionCredentialsFailure() ProvisionResult {
	return rejectedProvision("credentialsFailed", "user.error.failedToCreateUser", "Could not store the user's credentials.")
}

func provisionPartial(id string, passwordRequired bool) ProvisionResult {
	result := provisionCredentialsFailure()
	result.Status, result.ID = "partial", id
	result.Recovery = &ProvisionRecovery{ID: id, PasswordRequired: passwordRequired}
	return result
}

func provisionSuccess(status string, row database.Record, hasPassword bool) ProvisionResult {
	account := AccountFromRecord(row)
	return ProvisionResult{Status: status, ID: account.ID, Props: &account, HasPassword: &hasPassword}
}

// ProvisionUser is for trusted backend provisioning. Found identities never
// have their credentials changed. An explicit completion ID permits repair of
// a hashless account only when the supplied identity matches and OAuth is absent.
func (p *Provisioner) ProvisionUser(ctx context.Context, input ProvisionInput) ProvisionResult {
	if p == nil {
		return rejectedProvision("lookupFailed", "user.error.failedToReadUser", "User provisioning requires a data store.")
	}
	if input.Password != nil {
		switch {
		case PasswordTooLong(*input.Password, p.passwords, ""):
			return rejectedProvision("invalidPassword", "user.error.passwordTooLong", "Password is too long.")
		case PasswordTooShort(*input.Password):
			return rejectedProvision("invalidPassword", "user.error.passwordTooShort", "Password is too short.")
		}
	}
	row, failure := p.provisionProperties(input.Props)
	if failure.Status != "" {
		return failure
	}
	if input.CompleteID != "" {
		return p.completeProvision(ctx, input.CompleteID, row, input.Password)
	}
	existing, failure := p.lookup(ctx, row)
	if failure.Status != "" {
		return failure
	}
	if existing != nil {
		return p.existing(ctx, existing)
	}
	hash, failure := p.hash(input.Password)
	if failure.Status != "" {
		return failure
	}
	id, now := uuid.New(), p.config.Clock().UTC()
	row["id"], row["createdAt"], row["updatedAt"] = id, now, now
	stage := "user"
	write := func(ctx context.Context, target database.DataStore) error {
		created, err := target.Create(ctx, p.config.Table, row)
		if err != nil || created.Affected != 1 {
			return errors.Join(err, errors.New("user: provisioning did not create the user"))
		}
		if created.Data != nil {
			row = created.Data
		}
		stage = "credentials"
		return p.addCredentials(ctx, target, id, hash)
	}
	transactional, canTransact := p.store.(database.TransactionalDataStore)
	var err error
	if canTransact {
		err = transactional.WithinTransaction(ctx, write)
	} else {
		err = write(ctx, p.store)
	}
	if err == nil {
		return provisionSuccess("created", row, hash != "")
	}
	if stage == "credentials" {
		if !canTransact {
			return provisionPartial(id, input.Password != nil)
		}
		return provisionCredentialsFailure()
	}
	if raced, failure := p.lookup(ctx, row); failure.Status == "" && raced != nil {
		return p.existing(ctx, raced)
	}
	return rejectedProvision("userNotCreated", "resource.error.unableToCreate", "Could not create the user.")
}

func (p *Provisioner) provisionProperties(input ProvisionProps) (database.Record, ProvisionResult) {
	row := make(database.Record)
	if len(input.Extra) > 0 {
		sensitive := SensitiveUserColumns()
		for key, value := range input.Extra {
			if key == "id" || key == "createdAt" || key == "updatedAt" || slices.Contains(sensitive, key) {
				continue
			}
			row[key] = value
		}
	}
	if input.Username != nil {
		name, _ := wiretext.Prefix(strings.TrimSpace(*input.Username), 255)
		if name != "" {
			row["username"] = name
		}
	}
	if input.Email != nil {
		email := NormalizeEmail(*input.Email)
		if email != "" {
			if len(email) > 1023 {
				return nil, rejectedProvision("invalidProps", "user.error.emailInvalid", "Invalid email address.")
			}
			address, err := mail.ParseAddress(email)
			if err != nil || address.Address != email || !validation.IsEmail(email, false) {
				return nil, rejectedProvision("invalidProps", "user.error.emailInvalid", "Invalid email address.")
			}
			row["email"] = email
		}
	}
	for _, field := range []struct {
		name  string
		value *string
		limit int
	}{{"name", input.Name, 255}, {"bio", input.Bio, MaxBioLength}, {"avatar", input.Avatar, MaxAvatarLength}} {
		if field.value != nil {
			if _, truncated := wiretext.Prefix(*field.value, field.limit); truncated {
				return nil, rejectedProvision("invalidProps", "resource.error.unknownError", "A profile value exceeds its allowed length.")
			}
			row[field.name] = *field.value
		}
	}
	if input.EmailVerified != nil {
		row["emailVerified"] = *input.EmailVerified
	}
	if input.TwoFactorEnabled != nil {
		row["twoFactorEnabled"] = *input.TwoFactorEnabled
	}
	if input.OAuthServer != nil {
		if len(p.config.OAuthServers) > 0 && !slices.Contains(p.config.OAuthServers, *input.OAuthServer) {
			return nil, rejectedProvision("invalidProps", "resource.error.unknownError", "Invalid OAuth server.")
		}
		row["oauthServer"] = *input.OAuthServer
	}
	if input.OAuthID != nil {
		row["oauthId"] = *input.OAuthID
	}
	if input.OAuthData != nil {
		encoded, err := json.Marshal(input.OAuthData)
		if err != nil {
			return nil, rejectedProvision("invalidProps", "resource.error.unknownError", "Invalid OAuth data.")
		}
		row["oauthData"] = string(encoded)
	}
	if input.PlanKey != nil {
		if len(p.config.PlanKeys) > 0 && !slices.Contains(p.config.PlanKeys, *input.PlanKey) {
			return nil, rejectedProvision("invalidProps", "resource.error.unknownError", "Invalid plan key.")
		}
		row["planKey"] = *input.PlanKey
	}
	if input.PlanExpiresAt != nil {
		parsed, err := time.Parse(time.RFC3339Nano, *input.PlanExpiresAt)
		if err != nil {
			return nil, rejectedProvision("invalidProps", "resource.error.unknownError", "Invalid plan expiration timestamp.")
		}
		row["planExpiresAt"] = parsed.UTC()
	}
	if input.PlanAutoRenews != nil {
		row["planAutoRenews"] = *input.PlanAutoRenews
	}

	if p.config.Validate != nil {
		candidate := make(database.Record, len(row)+3)
		for k, v := range row {
			candidate[k] = v
		}
		stamp := p.config.Clock().UTC().Format("2006-01-02T15:04:05.000Z")
		candidate["id"] = uuid.New()
		candidate["createdAt"] = stamp
		candidate["updatedAt"] = stamp
		if ts, ok := candidate["planExpiresAt"].(time.Time); ok {
			candidate["planExpiresAt"] = ts.UTC().Format(time.RFC3339Nano)
		}
		validated, issues := p.config.Validate(candidate)
		if len(issues) > 0 {
			return nil, rejectedProvision("invalidProps", "resource.error.unknownError", (&validation.IssuesError{Issues: issues}).Error())
		}
		delete(validated, "id")
		delete(validated, "createdAt")
		delete(validated, "updatedAt")
		if rawTS, ok := validated["planExpiresAt"].(string); ok {
			if parsed, err := time.Parse(time.RFC3339Nano, rawTS); err == nil {
				validated["planExpiresAt"] = parsed.UTC()
			}
		}
		row = validated
	}

	var username string
	if raw, ok := row["username"].(string); ok {
		username = raw
	}
	var email string
	if raw, ok := row["email"].(string); ok {
		email = NormalizeEmail(raw)
		if email != "" {
			if len(email) > 1023 {
				return nil, rejectedProvision("invalidProps", "user.error.emailInvalid", "Invalid email address.")
			}
			address, err := mail.ParseAddress(email)
			if err != nil || address.Address != email || !validation.IsEmail(email, false) {
				return nil, rejectedProvision("invalidProps", "user.error.emailInvalid", "Invalid email address.")
			}
			row["email"] = email
		} else {
			delete(row, "email")
		}
	}
	if username == "" && email == "" {
		return nil, rejectedProvision("identityRequired", "user.error.identityRequired", "Provisioning needs a username or an email.")
	}
	if username != "" && !ValidUsername(username) {
		return nil, rejectedProvision("invalidUsername", "user.error.usernameInvalid", "Invalid username.")
	}
	return row, ProvisionResult{}
}

func (p *Provisioner) lookup(ctx context.Context, identity database.Record) (database.Record, ProvisionResult) {
	var existing database.Record
	for _, field := range []string{"username", "email"} {
		if identity[field] == nil {
			continue
		}
		row, err := p.store.FindOne(ctx, p.config.Table, []database.Condition{{Field: field, Operator: database.Equal, Value: identity[field]}})
		if err != nil {
			knownID := ""
			if existing != nil {
				knownID = resourcewire.ID(existing["id"])
			}
			return nil, provisionLookupFailure(knownID)
		}
		if row != nil {
			if existing != nil && resourcewire.ID(existing["id"]) != resourcewire.ID(row["id"]) {
				return nil, rejectedProvision("conflict", "user.error.usernameEmailConflict", "The username and email belong to different accounts.")
			}
			existing = row
		}
	}
	return existing, ProvisionResult{}
}

func (p *Provisioner) existing(ctx context.Context, row database.Record) ProvisionResult {
	id := resourcewire.ID(row["id"])
	secret, err := p.store.FindByID(ctx, p.config.Table+"Secrets", id)
	if err != nil {
		return provisionLookupFailure(id)
	}
	return provisionSuccess("existing", row, credentialHash(secret) != "")
}

func (p *Provisioner) hash(candidate *string) (string, ProvisionResult) {
	if candidate == nil {
		return "", ProvisionResult{}
	}
	if p.passwords != nil {
		hash, err := p.passwords.Hash(*candidate)
		if err == nil && hash != "" {
			return hash, ProvisionResult{}
		}
		if isPasswordTooLongError(err) {
			return "", rejectedProvision("invalidPassword", "user.error.passwordTooLong", "Password is too long.")
		}
	}
	return "", rejectedProvision("credentialsFailed", "user.error.failedToHashPassword", "Could not hash the password.")
}

func (p *Provisioner) addCredentials(ctx context.Context, target database.DataStore, id, hash string) error {
	row := database.Record{"id": id}
	if hash != "" {
		row["passwordHash"] = hash
	}
	secret, err := target.Create(ctx, p.config.Table+"Secrets", row)
	if err == nil && secret.Affected != 1 {
		err = errors.New("user: provisioning did not create credentials")
	}
	return err
}

func credentialHash(row database.Record) string {
	value, _ := row["passwordHash"].(string)
	return value
}

func (p *Provisioner) completeProvision(ctx context.Context, id string, identity database.Record, candidate *string) ProvisionResult {
	if !uuid.Valid(id) {
		return rejectedProvision("completeTargetMissing", "user.error.completeTargetMissing", "No account exists with the completion ID.")
	}
	row, failure := p.completionAccount(ctx, p.store, id, identity)
	if failure.Status != "" {
		return failure
	}
	secrets := p.config.Table + "Secrets"
	current, err := p.store.FindByID(ctx, secrets, id)
	if err != nil {
		return provisionLookupFailure(id)
	}
	if credentialHash(current) != "" || current != nil && candidate == nil {
		return provisionSuccess("existing", row, credentialHash(current) != "")
	}
	hash, failure := p.hash(candidate)
	if failure.Status != "" {
		failure.ID = id
		return failure
	}
	updated := false
	stage := "lock"
	transactional, canTransact := p.store.(database.TransactionalDataStore)
	write := func(ctx context.Context, target database.DataStore) error {
		if canTransact {
			// Keep the same account-then-credentials lock order as OAuth linking.
			// A no-op write lets portable SQL stores acquire the account lock.
			stage = "lock"
			_, err := target.UpdateMany(ctx, p.config.Table, []database.Condition{{Field: "id", Operator: database.Equal, Value: id}}, database.Record{"id": id})
			if err != nil {
				return err
			}
		}
		row, failure = p.completionAccount(ctx, target, id, identity)
		if failure.Status != "" {
			return errors.New("user: the account cannot be completed")
		}
		if current == nil {
			stage = "create"
			if err := p.addCredentials(ctx, target, id, hash); err != nil {
				return err
			}
			updated = true
			return nil
		}
		stage = "update"
		unchanged := database.Condition{Field: "passwordHash", Operator: database.IsNull}
		if current["passwordHash"] != nil {
			unchanged.Operator, unchanged.Value = database.Equal, ""
		}
		mutation, err := target.UpdateMany(ctx, secrets, []database.Condition{{Field: "id", Operator: database.Equal, Value: id}, unchanged}, database.Record{"passwordHash": hash})
		updated = err == nil && mutation.Affected == 1
		return err
	}
	if canTransact {
		err = transactional.WithinTransaction(ctx, write)
	} else {
		err = write(ctx, p.store)
	}
	if failure.Status != "" {
		return failure
	}
	if err == nil && updated {
		return provisionSuccess("completed", row, hash != "")
	}
	// A DB write error on UpdateMany (or account lock) must fail as credentialsFailed
	// rather than falling through to a FindByID read that silently masks the error as existing.
	if err != nil && stage != "create" {
		errKey := "user.error.failedToCreateUser"
		if candidate != nil {
			errKey = "user.error.failedToHashPassword"
		}
		result := rejectedProvision("credentialsFailed", errKey, err.Error())
		result.ID = id
		return result
	}
	stored, readErr := p.store.FindByID(ctx, secrets, id)
	if readErr != nil {
		return provisionLookupFailure(id)
	}
	if stored == nil {
		return provisionPartial(id, candidate != nil)
	}
	return provisionSuccess("existing", row, credentialHash(stored) != "")
}

func (p *Provisioner) completionAccount(ctx context.Context, target database.DataStore, id string, identity database.Record) (database.Record, ProvisionResult) {
	row, err := target.FindByID(ctx, p.config.Table, id)
	if err != nil {
		return nil, provisionLookupFailure(id)
	}
	if row == nil {
		return nil, rejectedProvision("completeTargetMissing", "user.error.completeTargetMissing", "No account exists with the completion ID.")
	}
	if wantUsername, ok := identity["username"].(string); ok && wantUsername != "" {
		storedUsername, _ := row["username"].(string)
		if storedUsername != wantUsername {
			return nil, rejectedProvision("completeIdentityMismatch", "user.error.completeIdentityMismatch", "The supplied identity does not match this account.")
		}
	}
	if wantEmail, ok := identity["email"].(string); ok && wantEmail != "" {
		rawStoredEmail, _ := row["email"].(string)
		if NormalizeEmail(rawStoredEmail) != NormalizeEmail(wantEmail) {
			return nil, rejectedProvision("completeIdentityMismatch", "user.error.completeIdentityMismatch", "The supplied identity does not match this account.")
		}
	}
	server, _ := row["oauthServer"].(string)
	if server != "" {
		return nil, rejectedProvision("completeNotOwned", "user.error.completeNotOwned", "This account signs in through an OAuth provider.")
	}
	return row, ProvisionResult{}
}
