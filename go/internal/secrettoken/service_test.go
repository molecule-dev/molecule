package secrettoken_test

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/resources/apikey"
	"github.com/molecule-dev/molecule/go/resources/deviceauthtoken"
)

func TestTypeScriptCredentialUtilities(t *testing.T) {
	raw, err := os.ReadFile("testdata/contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Prefix string
		Bytes  int
		Tail   int
		Masks  []struct {
			Value, Hash, Mask, Explicit string
		}
		Comparisons []struct {
			Left, Right string
			Equal       bool
		}
	}
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) != 2 {
		t.Fatal("invalid TypeScript credential utility fixture")
	}
	utilities := map[string]struct {
		bytes, tail          int
		generate, hash, mask func(string) string
		explicit             func(string, string) string
		equal                func(string, string) bool
	}{
		apikey.DefaultPrefix: {
			apikey.PlaintextBytes, apikey.MaskedTailLength, apikey.GeneratePlaintextToken,
			apikey.HashPlaintextToken, apikey.MaskPlaintextToken, apikey.MaskPlaintextTokenWithPrefix, apikey.ConstantTimeEqual,
		},
		deviceauthtoken.DefaultPrefix: {
			deviceauthtoken.PlaintextBytes, deviceauthtoken.MaskedTailLength, deviceauthtoken.GeneratePlaintextToken,
			deviceauthtoken.HashPlaintextToken, deviceauthtoken.MaskPlaintextToken, deviceauthtoken.MaskPlaintextTokenWithPrefix,
			deviceauthtoken.ConstantTimeEqual,
		},
	}
	for _, fixture := range cases {
		t.Run(fixture.Prefix, func(t *testing.T) {
			provider, ok := utilities[fixture.Prefix]
			if !ok || provider.bytes != fixture.Bytes || provider.tail != fixture.Tail {
				t.Fatal("credential defaults differed from TypeScript")
			}
			for _, sample := range fixture.Masks {
				if provider.hash(sample.Value) != sample.Hash || provider.mask(sample.Value) != sample.Mask ||
					provider.explicit(sample.Value, "go-fixture-") != sample.Explicit {
					t.Fatal("credential hashing or masking differed from TypeScript")
				}
			}
			for _, sample := range fixture.Comparisons {
				if provider.equal(sample.Left, sample.Right) != sample.Equal {
					t.Fatal("credential comparison differed from TypeScript")
				}
			}
			for _, prefix := range []string{fixture.Prefix, "go_custom_", ""} {
				token := provider.generate(prefix)
				tail, ok := strings.CutPrefix(token, prefix)
				entropy, err := base64.RawURLEncoding.Strict().DecodeString(tail)
				if !ok || err != nil || len(entropy) != fixture.Bytes || token == provider.generate(prefix) {
					t.Fatal("generated token has the wrong prefix, entropy size, or byte representation")
				}
			}
			// A lowercase segment in a valid random suffix must stay masked.
			fixtureTail := "hidden_" + strings.Repeat("A", 36)
			if provider.mask(fixture.Prefix+fixtureTail) != fixture.Prefix+"…AAAA" {
				t.Fatal("masking exposed part of a generated token's random bytes")
			}
		})
	}
}
