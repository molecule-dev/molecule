package user

import (
	"context"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/password"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

const (
	MinPasswordCharacters = 8
	MaxPasswordCharacters = 1024
	// MaxPasswordBytes is the fallback bound for providers with no declared credential policy.
	MaxPasswordBytes = 72
)

// PasswordTooShort measures the minimum in the client protocol's UTF-16 code units.
func PasswordTooShort(value string) bool {
	_, reachesMinimum := wiretext.Prefix(value, MinPasswordCharacters-1)
	return !reachesMinimum
}

// PasswordTooLong checks a new password or a candidate for an existing hash.
func PasswordTooLong(value string, provider password.Provider, hash string) bool {
	maxBytes := MaxPasswordBytes
	if policy, ok := provider.(password.CredentialPolicy); ok {
		if limit := policy.MaxPasswordBytes(hash); limit > 0 {
			maxBytes = limit
		}
	}
	if len(value) > maxBytes {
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
	Username   string `json:"username"`
	Email      string `json:"email"`
	Password   string `json:"password"`
	ResetToken string `json:"passwordResetToken"`
	Device     string `json:"deviceName"`
	TOTP       string `json:"twoFactorToken"`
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
