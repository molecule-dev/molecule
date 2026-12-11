package encryption_test

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/encryption/aes"
	"github.com/molecule-dev/molecule/go/bonds/encryption/webcrypto"
	"github.com/molecule-dev/molecule/go/bonds/i18n/simple"
	"github.com/molecule-dev/molecule/go/core/encryption"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestEncryptionRegistryAndStreamContract(t *testing.T) {
	registry := new(bond.Registry)
	translator := simple.New("en")
	translator.Add("en", map[string]string{"encryption.error.noProvider": "Configure the encryption bond."})
	if err := bond.Register[i18n.Provider](registry, i18n.Category, translator); err != nil {
		t.Fatal(err)
	}
	if _, err := encryption.Encrypt(registry, "go-fixture", "go-scope"); !errors.Is(err, encryption.ErrUnbonded) ||
		err.Error() != "Configure the encryption bond." || errors.Unwrap(err) == nil {
		t.Fatal("missing encryption bond did not retain its localized cause")
	}
	oldKey, newKey := strings.Repeat("3a", 32), strings.Repeat("4b", 32)
	provider, err := aes.New(aes.Config{Key: oldKey})
	if err != nil {
		t.Fatal(err)
	}
	fieldOnly, err := webcrypto.New(webcrypto.Config{Key: oldKey})
	if err != nil || encryption.HasStreamEncryption(fieldOnly) || !encryption.HasStreamEncryption(provider) {
		t.Fatal("stream capability was not distinguished from field-only encryption")
	}
	if err := bond.RegisterNamed(registry, encryption.Category, "go-named", provider); err != nil || encryption.HasProvider(registry) {
		t.Fatal("a named encryption bond was selected as an implicit default")
	}
	if err := encryption.SetProvider(registry, provider); err != nil || !encryption.HasProvider(registry) {
		t.Fatal("provider installation did not create an explicit encryption default")
	}
	const text, scope = "go-protected field", "go-resource-scope"
	ciphertext, err := encryption.Encrypt(registry, text, scope)
	if err != nil || ciphertext == "" || strings.Contains(ciphertext, text) {
		t.Fatal("the bonded provider did not encrypt the field")
	}
	if _, err := encryption.Decrypt(registry, ciphertext, "go-unrelated-scope"); err == nil {
		t.Fatal("field was decrypted with a different authenticated scope")
	}
	if err := encryption.RotateKey(registry, oldKey, newKey); err != nil {
		t.Fatal("key rotation did not reach the configured provider")
	}
	if restored, err := encryption.Decrypt(registry, ciphertext, scope); err != nil || restored != text {
		t.Fatal("the configured keyring could not decrypt pre-rotation ciphertext")
	}
	digest, err := encryption.Hash(registry, text)
	if err != nil || digest == "" {
		t.Fatal("the bound encryption provider did not produce a digest")
	}
	if matched, err := encryption.Verify(registry, text, digest); err != nil || !matched {
		t.Fatal("the bound encryption provider could not verify its own digest")
	}
	if matched, err := encryption.Verify(registry, "go-other-field", digest); err != nil || matched {
		t.Fatal("provider verified a digest for a different input")
	}
	var wire, decoded bytes.Buffer
	options := encryption.StreamOptions{AssociatedData: scope}
	if err := provider.EncryptStream(t.Context(), &wire, strings.NewReader(text), options); err != nil {
		t.Fatal(err)
	}
	if err := provider.DecryptStream(t.Context(), &decoded, bytes.NewReader(wire.Bytes()), options); err != nil || decoded.String() != text {
		t.Fatal("the stream did not round-trip through the registered provider")
	}
	badScope := provider.DecryptStream(t.Context(), &bytes.Buffer{}, bytes.NewReader(wire.Bytes()), encryption.StreamOptions{AssociatedData: "go-other-scope"})
	if code, recognized := encryption.StreamErrorCode(fmt.Errorf("stream: %w", badScope)); !recognized || code != encryption.StreamAuthentication {
		t.Fatal("wrapped stream authentication failure lost its public code")
	}
	if _, recognized := encryption.StreamErrorCode(&encryption.StreamError{Code: "fixture-unknown"}); recognized {
		t.Fatal("unsupported stream error code registered as part of the public contract")
	}
}
