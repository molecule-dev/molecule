package user

import (
	"context"
	"errors"
	"net/http"
	"strings"

	cryptobcrypt "golang.org/x/crypto/bcrypt"

	"github.com/molecule-dev/molecule/go/bonds/password/bcrypt"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

const (
	MinPasswordCharacters = 8
	MaxPasswordCharacters = 1024
	// MaxPasswordBytes is the bcrypt byte bound, kept exported for callers
	// such as go/app that interpolate bcrypt's maximum byte limit.
	MaxPasswordBytes = bcrypt.MaxPasswordBytes
)

// ErrPasswordTooLong identifies a password that exceeds the active password
// provider's length bound.
var ErrPasswordTooLong = errors.New("user: password is too long")

// RangeError represents a password-provider length range error (mirroring JS
// RangeError thrown by bcrypt providers on overlong passwords).
type RangeError struct {
	Message string
}

func (e *RangeError) Error() string {
	if e == nil || e.Message == "" {
		return "RangeError: password is too long"
	}
	return "RangeError: " + e.Message
}

func (e *RangeError) Unwrap() error { return ErrPasswordTooLong }

func isBcryptProvider(provider password.Provider) bool {
	switch provider.(type) {
	case bcrypt.Provider, *bcrypt.Provider:
		return true
	default:
		return false
	}
}

func isPasswordTooLongError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrPasswordTooLong) || errors.Is(err, cryptobcrypt.ErrPasswordTooLong) {
		return true
	}
	var rangeErr *RangeError
	if errors.As(err, &rangeErr) {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "password") &&
		(strings.Contains(lower, "too long") ||
			strings.Contains(lower, "exceeds") ||
			strings.Contains(lower, "at most") ||
			strings.Contains(lower, "rangeerror"))
}

// PasswordTooShort measures the minimum in the client protocol's UTF-16 code units.
func PasswordTooShort(value string) bool {
	_, reachesMinimum := wiretext.Prefix(value, MinPasswordCharacters-1)
	return !reachesMinimum
}

// PasswordTooLong checks a new password or a candidate for an existing hash.
// When provider implements password.CredentialPolicy, its declared byte limit is
// enforced (a non-positive limit means no byte limit beyond MaxPasswordCharacters).
// Bcrypt providers enforce bcrypt's 72-byte limit. Other providers without a
// CredentialPolicy are bounded only by MaxPasswordCharacters.
func PasswordTooLong(value string, provider password.Provider, hash string) bool {
	if policy, ok := provider.(password.CredentialPolicy); ok {
		if limit := policy.MaxPasswordBytes(hash); limit > 0 && len(value) > limit {
			return true
		}
	} else if isBcryptProvider(provider) && len(value) > bcrypt.MaxPasswordBytes {
		return true
	}
	_, truncated := wiretext.Prefix(value, MaxPasswordCharacters)
	return truncated
}

// Account is the signed-in profile. It contains no password, reset or TOTP secrets.
type Account struct {
	PublicProfile
	CreatedAt        string  `json:"createdAt"`
	UpdatedAt        string  `json:"updatedAt"`
	Email            *string `json:"email"`
	EmailVerified    bool    `json:"emailVerified"`
	TwoFactorEnabled bool    `json:"twoFactorEnabled"`
	OAuthServer      *string `json:"oauthServer"`
	PlanKey          *string `json:"planKey"`
	PlanExpiresAt    *string `json:"planExpiresAt"`
	PlanAutoRenews   bool    `json:"planAutoRenews"`
}

// AccountFromRecord projects the account columns a signed-in user may read.
func AccountFromRecord(row database.Record) Account {
	return Account{
		PublicProfile: publicProfile(row), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"]),
		Email: resourcewire.OptionalString(row["email"]), EmailVerified: resourcewire.Bool(row["emailVerified"]),
		TwoFactorEnabled: resourcewire.Bool(row["twoFactorEnabled"]), OAuthServer: resourcewire.OptionalString(row["oauthServer"]),
		PlanKey: resourcewire.OptionalString(row["planKey"]), PlanExpiresAt: resourcewire.OptionalTime(row["planExpiresAt"]),
		PlanAutoRenews: resourcewire.Bool(row["planAutoRenews"]),
	}
}

type CreateAccountInput struct {
	Username *string `json:"username"`
	Name     *string `json:"name"`
	Email    *string `json:"email"`
	Password string  `json:"password"`
	Device   string  `json:"deviceName"`
}

func (CreateAccountInput) String() string     { return "Create account input" }
func (i CreateAccountInput) GoString() string { return i.String() }

type SignInInput struct {
	Username string `json:"username"`
	Email    string `json:"email"`
	Password string `json:"password"`
	// ResetToken is accepted by the HTTP POST /users/log-in route (LogInInput).
	// Programmatic sign-in via SignIn strips ResetToken to match TS accounts.signIn.
	ResetToken string `json:"passwordResetToken"`
	Device     string `json:"deviceName"`
	TOTP       string `json:"twoFactorToken"`
}

// LogInInput aliases SignInInput for HTTP login routes that accept one-time reset tokens.
type LogInInput = SignInInput

// WithoutResetToken returns a copy of SignInInput with ResetToken cleared,
// matching the TS accounts.signIn contract where reset tokens are not accepted.
func (i SignInInput) WithoutResetToken() SignInInput {
	i.ResetToken = ""
	return i
}

func (SignInInput) String() string     { return "Sign-in input" }
func (i SignInInput) GoString() string { return i.String() }

type AccountSession struct {
	User     Account `json:"user"`
	Token    string  `json:"token"`
	DeviceID string  `json:"deviceId"`
}

func (AccountSession) String() string     { return "User account session" }
func (s AccountSession) GoString() string { return s.String() }

// AccountError describes refusals in a form custom routes can localize and map.
type AccountError struct {
	Reason   string
	Field    string
	Status   int
	ErrorKey string
	Message  string
}

func (e *AccountError) Error() string { return e.Message }

// AccountService lets custom HTTP routes share the mounted routes' validation,
// password checks, device lifetime and token signing. Passing a response writes
// the normal session headers and cookies. Passing nil yields only the result.
type AccountService interface {
	CreateAccount(context.Context, http.ResponseWriter, CreateAccountInput) (AccountSession, error)
	SignIn(context.Context, http.ResponseWriter, SignInInput) (AccountSession, error)
	CheckPassword(context.Context, string, string) (bool, error)
	IssueSession(context.Context, http.ResponseWriter, string, string) (AccountSession, error)
	ProvisionUser(context.Context, ProvisionInput) ProvisionResult
}

// CreateAccount delegates signup to service, returning an AccountError if service is nil.
func CreateAccount(ctx context.Context, service AccountService, writer http.ResponseWriter, input CreateAccountInput) (AccountSession, error) {
	if service == nil {
		return AccountSession{}, &AccountError{
			Reason:   "unavailable",
			Status:   http.StatusInternalServerError,
			ErrorKey: "user.error.failedToCreateUser",
			Message:  "Account service is not configured.",
		}
	}
	return service.CreateAccount(ctx, writer, input)
}

// SignIn performs programmatic password sign-in through service.
// Unlike the HTTP POST /users/log-in handler, programmatic SignIn never accepts
// a password-reset token (ResetToken is stripped before delegation), matching
// the TypeScript @molecule/api-resource-user signIn() contract.
func SignIn(ctx context.Context, service AccountService, writer http.ResponseWriter, input SignInInput) (AccountSession, error) {
	if service == nil {
		return AccountSession{}, &AccountError{
			Reason:   "unavailable",
			Status:   http.StatusInternalServerError,
			ErrorKey: "user.error.loginFailed",
			Message:  "Account service is not configured.",
		}
	}
	return service.SignIn(ctx, writer, input.WithoutResetToken())
}

// CheckPassword verifies a candidate password through service.
func CheckPassword(ctx context.Context, service AccountService, userID, candidate string) (bool, error) {
	if service == nil {
		return false, &AccountError{
			Reason:   "unavailable",
			Status:   http.StatusInternalServerError,
			ErrorKey: "user.error.failedToReadUser",
			Message:  "Account service is not configured.",
		}
	}
	return service.CheckPassword(ctx, userID, candidate)
}

// IssueSession issues a device-bound session for an already-authenticated user through service.
func IssueSession(ctx context.Context, service AccountService, writer http.ResponseWriter, userID, deviceName string) (AccountSession, error) {
	if service == nil {
		return AccountSession{}, &AccountError{
			Reason:   "unavailable",
			Status:   http.StatusInternalServerError,
			ErrorKey: "user.error.failedToCreateSession",
			Message:  "Account service is not configured.",
		}
	}
	return service.IssueSession(ctx, writer, userID, deviceName)
}
