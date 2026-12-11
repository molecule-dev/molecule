package totp_test

import (
	"bytes"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/png"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/twofactor/totp"
	"github.com/molecule-dev/molecule/go/core/twofactor"
)

func TestLegacyTOTPEnrollment(t *testing.T) {
	provider := totp.Provider{}
	encoder := base32.StdEncoding.WithPadding(base32.NoPadding)
	legacy := encoder.EncodeToString([]byte("go-legacy!"))
	truncated := encoder.EncodeToString([]byte("go-legacy"))
	const token = "893935"
	params := twofactor.VerifyParams{Secret: legacy, Token: token, Now: time.Unix(59, 0)}
	result, err := provider.VerifyWithOptions(params)
	if err != nil || !result.Valid || result.TimeStep != 1 {
		t.Fatal("the existing 80-bit enrollment could not sign in")
	}
	params.AfterTimeStep = &result.TimeStep
	result, err = provider.VerifyWithOptions(params)
	if err != nil || result.Valid || result.Reason != twofactor.Replay {
		t.Fatal("the legacy enrollment accepted an already used code")
	}
	params.Secret = truncated
	if _, err := provider.VerifyWithOptions(params); !errors.Is(err, twofactor.ErrInvalidSecret) {
		t.Fatal("a truncated stored secret did not fail validation")
	}
	if secret, err := encoder.DecodeString(provider.GenerateSecret()); err != nil || len(secret) != 20 {
		t.Fatal("new enrollments must still use 160-bit secrets")
	}
	t.Run("typescript_provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_TOTP_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the TypeScript TOTP provider fixture")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute path for the TypeScript TOTP provider fixture")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedLegacyTOTP)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_TOTP_LEGACY=" + legacy, "GO_TOTP_TRUNCATED=" + truncated, "GO_TOTP_CODE=" + token}
		if err := command.Run(); err != nil {
			t.Fatal("the TypeScript provider did not match legacy verification, replay, or enrollment behavior")
		}
	})
}

const publishedLegacyTOTP = `
import assert from 'node:assert/strict';
import {provider} from './provider.mjs';
Date.now=()=>59000;
const options={secret:process.env.GO_TOTP_LEGACY,token:process.env.GO_TOTP_CODE};
assert.deepEqual(await provider.verify(options),{valid:true,timeStep:1});
assert.deepEqual(await provider.verify({...options,afterTimeStep:1}),{valid:false,reason:'replay'});
await assert.rejects(async()=>provider.verify({...options,secret:process.env.GO_TOTP_TRUNCATED}), {message:/minimum 10 bytes/});
assert.match(await provider.generateSecret(),/^[A-Z2-7]{32}$/);
`

func TestTOTPContract(t *testing.T) {
	p := totp.Provider{}
	// RFC 6238 test vector at Unix time 59, using six output digits.
	secret := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString([]byte("12345678901234567890"))
	if result := p.Verify(secret, "287 082", time.Unix(59, 0), -1); !result.Valid || result.TimeStep != 1 {
		t.Fatal("RFC 6238 input was not accepted")
	}
	for _, code := range []string{"287082", "123", "abcdef"} {
		if p.Verify(secret, code, time.Unix(59, 0), 1).Valid {
			t.Fatal("replayed or malformed code accepted")
		}
	}
	if p.Verify(secret, "287082", time.Unix(120, 0), -1).Valid {
		t.Fatal("code accepted beyond the default window")
	}
	fresh := p.GenerateSecret()
	if fresh == p.GenerateSecret() || len(fresh) != 32 {
		t.Fatal("generated secrets must have independent entropy")
	}
	urls, err := p.URLs("Go App", "go@example.test", fresh)
	if err != nil {
		t.Fatal(err)
	}
	key, err := url.Parse(urls.KeyURL)
	if err != nil || key.Scheme != "otpauth" || key.Host != "totp" ||
		key.Query().Get("secret") != fresh || key.Query().Get("issuer") != "Go App" {
		t.Fatal("invalid authenticator URI")
	}
	data, ok := strings.CutPrefix(urls.QRImageURL, "data:image/png;base64,")
	if !ok {
		t.Fatal("missing QR image data URL")
	}
	decoded, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		t.Fatal("invalid QR image encoding")
	}
	if _, err = png.Decode(bytes.NewReader(decoded)); err != nil {
		t.Fatal("invalid QR image")
	}
}

func TestTOTPVerificationReasonsAndCustomWindow(t *testing.T) {
	provider := totp.Provider{}
	secret := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString([]byte("12345678901234567890"))
	params := twofactor.VerifyParams{Secret: strings.ToLower(secret), Token: "287\uFEFF082", Now: time.Unix(59, 0)}
	valid, err := provider.VerifyWithOptions(params)
	if err != nil || !valid.Valid || valid.TimeStep != 1 || valid.Reason != "" {
		t.Fatalf("RFC code or common Authenticator whitespace failed: %v", err)
	}
	params.AfterTimeStep = &valid.TimeStep
	replayed, err := provider.VerifyWithOptions(params)
	if err != nil || replayed.Valid || replayed.Reason != twofactor.Replay {
		t.Fatalf("consumed step was not classified as a replay: %v", err)
	}
	params.Now = time.Unix(14, 0)
	params.EpochTolerance = &twofactor.Tolerance{Future: 45 * time.Second}
	cursor := int64(2)
	params.AfterTimeStep = &cursor
	replayed, err = provider.VerifyWithOptions(params)
	if err != nil || replayed.Valid || replayed.Reason != twofactor.Replay {
		t.Fatalf("unreachable clock cursor did not produce a user-level replay result: %v", err)
	}
	params.AfterTimeStep = nil
	params.EpochTolerance.Future = 15 * time.Second
	if result, err := provider.VerifyWithOptions(params); err != nil || result.Valid || result.Reason != "" {
		t.Fatalf("narrow acceptance window incorrectly allowed a future code: %v", err)
	}
	params.EpochTolerance.Future = 16 * time.Second
	if result, err := provider.VerifyWithOptions(params); err != nil || !result.Valid || result.TimeStep != 1 {
		t.Fatalf("custom window did not accept a code at the exact boundary: %v", err)
	}
	params.EpochTolerance.Future = -time.Second
	if _, err := provider.VerifyWithOptions(params); !errors.Is(err, twofactor.ErrInvalidTolerance) {
		t.Fatalf("invalid custom window did not fail explicitly: %v", err)
	}
	params.EpochTolerance = nil
	params.Secret = "go-malformed-fixture"
	if _, err := provider.VerifyWithOptions(params); !errors.Is(err, twofactor.ErrInvalidSecret) {
		t.Fatalf("malformed stored secret was treated as a wrong code: %v", err)
	}
	params.Token = "12345"
	if result, err := provider.VerifyWithOptions(params); err != nil || result.Valid || result.Reason != twofactor.Format {
		t.Fatalf("malformed user input did not receive format feedback: %v", err)
	}
	for _, fixture := range []struct {
		result twofactor.Result
		wire   string
	}{
		{twofactor.Result{Valid: true}, `{"valid":true,"timeStep":0}`},
		{twofactor.Result{Reason: twofactor.Replay}, `{"valid":false,"reason":"replay"}`},
		{twofactor.Result{}, `{"valid":false}`},
	} {
		if body, err := json.Marshal(fixture.result); err != nil || string(body) != fixture.wire {
			t.Fatalf("TOTP result did not match the published JSON envelope: %v", err)
		}
	}
}

func TestAuthenticatorURIContractWithReservedCharacters(t *testing.T) {
	provider := totp.Provider{}
	secret := provider.GenerateSecret()
	result, err := provider.URLs("Go !:App/Space", "go.test+name@example.test", secret)
	if err != nil {
		t.Fatal("could not render an authenticator URI")
	}
	uri, err := url.Parse(result.KeyURL)
	if err != nil || uri.EscapedPath() != "/Go%20!:App%2FSpace:go.test%2Bname%40example.test" ||
		uri.Query().Get("issuer") != "Go !:App/Space" || uri.Query().Get("secret") != secret || len(uri.Query()) != 2 {
		t.Fatal("authenticator URI differed from the pinned TypeScript format")
	}
}
