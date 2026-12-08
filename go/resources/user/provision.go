package user

import (
	"context"
	"errors"
	"net/mail"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

type ProvisionProps struct {
	Username *string
	Email    *string
	Name     *string
	Bio      *string
	Avatar   *string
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
	Table string
	Clock func() time.Time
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
	return &Provisioner{store: store, passwords: passwords, config: config}, nil
}

func rejectedProvision(reason, key, message string) ProvisionResult {
	return ProvisionResult{Status: "failed", Reason: reason, ErrorKey: key, Error: message}
}

func provisionLookupFailure() ProvisionResult {
	return rejectedProvision("lookupFailed", "user.error.failedToReadUser", "Could not read the user.")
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
		case len(*input.Password) > MaxPasswordBytes:
			return rejectedProvision("invalidPassword", "user.error.passwordTooLong", "Password is too long.")
		case utf8.RuneCountInString(*input.Password) < MinPasswordCharacters:
			return rejectedProvision("invalidPassword", "user.error.passwordTooShort", "Password is too short.")
		}
	}
	row, failure := provisionProperties(input.Props)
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

func provisionProperties(input ProvisionProps) (database.Record, ProvisionResult) {
	row := make(database.Record)
	if input.Username != nil {
		name, _ := wiretext.Prefix(strings.TrimSpace(*input.Username), 255)
		if name != "" {
			if !ValidUsername(name) {
				return nil, rejectedProvision("invalidUsername", "user.error.usernameInvalid", "Invalid username.")
			}
			row["username"] = name
		}
	}
	if input.Email != nil {
		email := strings.ToLower(strings.TrimSpace(*input.Email))
		if email != "" {
			address, err := mail.ParseAddress(email)
			if err != nil || address.Address != email || !strings.Contains(email, ".") || len(email) > 1023 {
				return nil, rejectedProvision("invalidProps", "user.error.emailInvalid", "Invalid email address.")
			}
			row["email"] = email
		}
	}
	if len(row) == 0 {
		return nil, rejectedProvision("identityRequired", "user.error.identityRequired", "Provisioning needs a username or an email.")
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
			return nil, provisionLookupFailure()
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
	secret, err := p.store.FindByID(ctx, p.config.Table+"Secrets", resourcewire.ID(row["id"]))
	if err != nil {
		return provisionLookupFailure()
	}
	return provisionSuccess("existing", row, credentialHash(secret) != "")
}

func (p *Provisioner) hash(candidate *string) (string, ProvisionResult) {
	if candidate == nil {
		return "", ProvisionResult{}
	}
	if p.passwords != nil {
		if hash, err := p.passwords.Hash(*candidate); err == nil && hash != "" {
			return hash, ProvisionResult{}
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
		return provisionLookupFailure()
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
	transactional, canTransact := p.store.(database.TransactionalDataStore)
	write := func(ctx context.Context, target database.DataStore) error {
		if canTransact {
			// Keep the same account-then-credentials lock order as OAuth linking.
			// A no-op write lets portable SQL stores acquire the account lock.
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
			if err := p.addCredentials(ctx, target, id, hash); err != nil {
				return err
			}
			updated = true
			return nil
		}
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
	stored, err := p.store.FindByID(ctx, secrets, id)
	if err != nil {
		failure := provisionLookupFailure()
		failure.ID = id
		return failure
	}
	if stored == nil {
		return provisionPartial(id, candidate != nil)
	}
	return provisionSuccess("existing", row, credentialHash(stored) != "")
}

func (p *Provisioner) completionAccount(ctx context.Context, target database.DataStore, id string, identity database.Record) (database.Record, ProvisionResult) {
	row, err := target.FindByID(ctx, p.config.Table, id)
	if err != nil {
		return nil, provisionLookupFailure()
	}
	if row == nil {
		return nil, rejectedProvision("completeTargetMissing", "user.error.completeTargetMissing", "No account exists with the completion ID.")
	}
	for _, field := range []string{"username", "email"} {
		if identity[field] != nil && identity[field] != row[field] {
			return nil, rejectedProvision("completeIdentityMismatch", "user.error.completeIdentityMismatch", "The supplied identity does not match this account.")
		}
	}
	server, _ := row["oauthServer"].(string)
	if server != "" {
		return nil, rejectedProvision("completeNotOwned", "user.error.completeNotOwned", "This account signs in through an OAuth provider.")
	}
	return row, ProvisionResult{}
}
