// Package twofactor defines two-factor enrollment and verification.
package twofactor

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the two-factor provider bond category.
const Category = "two-factor"

var (
	ErrUnbonded             = errors.New("two-factor provider is not configured")
	ErrInvalidSecret        = errors.New("two-factor: stored secret is unusable; repeat enrollment")
	ErrInvalidTolerance     = errors.New("two-factor: invalid epoch tolerance")
	ErrToleranceUnsupported = errors.New("two-factor: provider does not support custom epoch tolerance")
)

// URLs holds the authenticator URI and its QR image data URL.
type URLs struct {
	KeyURL     string `json:"keyUrl"`
	QRImageURL string `json:"QRImageUrl"`
}

// Result identifies the consumed time step of an accepted challenge.
type Result struct {
	Valid    bool   `json:"valid"`
	TimeStep int64  `json:"timeStep,omitempty"`
	Reason   Reason `json:"reason,omitempty"`
}

// Reason identifies a rejected code that needs specific client feedback.
type Reason string

const (
	Format Reason = "format"
	Replay Reason = "replay"
)

func (r Result) MarshalJSON() ([]byte, error) {
	wire := struct {
		Valid    bool   `json:"valid"`
		TimeStep *int64 `json:"timeStep,omitempty"`
		Reason   Reason `json:"reason,omitempty"`
	}{Valid: r.Valid}
	if r.Valid {
		wire.TimeStep = &r.TimeStep
	} else {
		wire.Reason = r.Reason
	}
	return json.Marshal(wire)
}

// VerifyParams contains the credential, pinned clock, and replay cutoff.
// A nil cutoff leaves verification available for the first use of a secret.
// A zero Now uses the current clock.
type VerifyParams struct {
	Secret, Token  string
	Now            time.Time
	AfterTimeStep  *int64
	EpochTolerance *Tolerance
}

// Tolerance defines the accepted past and future intervals around Now.
type Tolerance struct{ Past, Future time.Duration }

// Provider enrolls and verifies two-factor codes. Verify accepts only a step
// newer than after, so the caller can persist it atomically to prevent replay.
type Provider interface {
	GenerateSecret() string
	URLs(service, user, secret string) (URLs, error)
	Verify(secret, code string, now time.Time, after int64) Result
}

// DetailedVerifier supports custom tolerance and distinguishes stored secret
// errors from an incorrect or replayed user code.
type DetailedVerifier interface {
	VerifyWithOptions(VerifyParams) (Result, error)
}

// SetProvider installs the default provider in an application registry.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider resolves the default provider or returns ErrUnbonded.
func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func GenerateSecret(registry *bond.Registry) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.GenerateSecret(), nil
}

func GetURLs(registry *bond.Registry, service, user, secret string) (URLs, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return URLs{}, err
	}
	return provider.URLs(service, user, secret)
}

// Verify asks the bonded provider to verify a code without consuming it. Save
// a successful time step atomically with the operation that uses the code.
func Verify(registry *bond.Registry, params VerifyParams) (Result, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result{}, err
	}
	if params.Now.IsZero() {
		params.Now = time.Now()
	}
	if detailed, ok := provider.(DetailedVerifier); ok {
		return detailed.VerifyWithOptions(params)
	}
	if params.EpochTolerance != nil {
		return Result{}, ErrToleranceUnsupported
	}
	after := int64(-1)
	if params.AfterTimeStep != nil {
		after = *params.AfterTimeStep
	}
	return provider.Verify(params.Secret, params.Token, params.Now, after), nil
}
