package twofactor_test

import (
	"errors"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/twofactor/totp"
	"github.com/molecule-dev/molecule/go/core/twofactor"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type legacyProvider struct{}

func (legacyProvider) GenerateSecret() string { return "go-legacy-fixture" }
func (legacyProvider) URLs(_, _, _ string) (twofactor.URLs, error) {
	return twofactor.URLs{KeyURL: "go-legacy-uri"}, nil
}
func (legacyProvider) Verify(_, _ string, now time.Time, after int64) twofactor.Result {
	return twofactor.Result{Valid: !now.IsZero() && after == -1, TimeStep: 1}
}

func TestTwoFactorRegistryContract(t *testing.T) {
	var first, second bond.Registry
	if twofactor.HasProvider(&first) || twofactor.HasProvider(nil) {
		t.Fatal("empty registry reported a two-factor provider")
	}
	if _, err := twofactor.GenerateSecret(&first); !errors.Is(err, twofactor.ErrUnbonded) {
		t.Fatalf("missing enrollment provider: %v", err)
	}
	if err := twofactor.SetProvider(&first, legacyProvider{}); err != nil {
		t.Fatal(err)
	}
	if !twofactor.HasProvider(&first) || twofactor.HasProvider(&second) {
		t.Fatal("registry did not isolate the new provider")
	}
	if result, err := twofactor.Verify(&first, twofactor.VerifyParams{}); err != nil || !result.Valid || result.TimeStep != 1 {
		t.Fatalf("legacy provider lost the first-use defaults: %v", err)
	}
	if _, err := twofactor.Verify(&first, twofactor.VerifyParams{EpochTolerance: &twofactor.Tolerance{}}); !errors.Is(err, twofactor.ErrToleranceUnsupported) {
		t.Fatalf("custom tolerance was silently ignored by a legacy provider: %v", err)
	}
	if err := twofactor.SetProvider(&first, totp.Provider{}); err != nil {
		t.Fatal(err)
	}
	secret, err := twofactor.GenerateSecret(&first)
	if err != nil || len(secret) != 32 {
		t.Fatalf("two-factor enrollment did not delegate to the replacement provider: %v", err)
	}
	if urls, err := twofactor.GetURLs(&first, "Go App", "go@example.test", secret); err != nil || urls.KeyURL == "" || urls.QRImageURL == "" {
		t.Fatalf("enrollment URI and image were not returned: %v", err)
	}
	if result, err := twofactor.Verify(&first, twofactor.VerifyParams{Secret: secret, Token: "bad fixture"}); err != nil || result.Reason != twofactor.Format {
		t.Fatalf("detailed provider did not return the protocol failure: %v", err)
	}
}
