// Package encryption defines field encryption and authenticated stream contracts.
package encryption

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the encryption provider bond category.
const Category = "encryption"

// StreamFormat identifies the Molecule chunked AEAD framing.
const StreamFormat = "mol-aead-chunked-v2"

const (
	StreamErrorName         = "EncryptionStreamError"
	StreamBadHeader         = "bad-header"
	StreamUnknownKeyVersion = "unknown-key-version"
	StreamUnknownKey        = "unknown-key"
	StreamAuthentication    = "auth"
	StreamTruncated         = "truncated"
	StreamOverflow          = "overflow"
	StreamInternal          = "internal"
)

var ErrUnbonded = errors.New("encryption provider is not configured")

type Config struct {
	Key        string
	Algorithm  string
	KeyVersion *uint16
}

// Provider encrypts, decrypts, hashes, and rotates field encryption keys.
type Provider interface {
	Encrypt(plaintext, associatedData string) (string, error)
	Decrypt(ciphertext, associatedData string) (string, error)
	Hash(string) string
	Verify(data, digest string) bool
	Rotate(oldKey, newKey string) error
}

// StreamOptions specifies authenticated context and optional encryption chunk size.
type StreamOptions struct {
	AssociatedData string
	ChunkBytes     int
}

// StreamingProvider additionally encrypts and decrypts bounded streams.
type StreamingProvider interface {
	Provider
	EncryptStream(context.Context, io.Writer, io.Reader, StreamOptions) error
	DecryptStream(context.Context, io.Writer, io.Reader, StreamOptions) error
}

// StreamError distinguishes framing, authentication, and configuration failures.
type StreamError struct {
	Code  string
	Cause error
}

func (e *StreamError) Error() string { return fmt.Sprintf("encryption stream: %s", e.Code) }
func (e *StreamError) Unwrap() error { return e.Cause }

// StreamErrorCode recognizes a documented stream failure through an error chain.
func StreamErrorCode(err error) (string, bool) {
	var failure *StreamError
	if !errors.As(err, &failure) || failure == nil {
		return "", false
	}
	switch failure.Code {
	case StreamBadHeader, StreamUnknownKeyVersion, StreamUnknownKey, StreamAuthentication, StreamTruncated, StreamOverflow, StreamInternal:
		return failure.Code, true
	}
	return "", false
}

func HasStreamEncryption(provider Provider) bool {
	_, supported := provider.(StreamingProvider)
	return supported
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err == nil {
		return provider, nil
	}
	translator, _ := bond.GetSingleton[i18n.Provider](registry, i18n.Category)
	message := i18n.Translate(translator, "encryption.error.noProvider", nil, i18n.Options{
		Fallback: "Encryption provider not configured. Bond one first using bond('encryption', provider).",
	})
	return nil, providerError{message: message, cause: err}
}

func HasProvider(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Provider](registry, Category)
	return found
}

func Encrypt(registry *bond.Registry, plaintext, associatedData string) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.Encrypt(plaintext, associatedData)
}

func Decrypt(registry *bond.Registry, ciphertext, associatedData string) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.Decrypt(ciphertext, associatedData)
}

func Hash(registry *bond.Registry, data string) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.Hash(data), nil
}

func Verify(registry *bond.Registry, data, digest string) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.Verify(data, digest), nil
}

func RotateKey(registry *bond.Registry, oldKey, newKey string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Rotate(oldKey, newKey)
}

type providerError struct {
	message string
	cause   error
}

func (e providerError) Error() string        { return e.message }
func (e providerError) Unwrap() error        { return e.cause }
func (e providerError) Is(target error) bool { return target == ErrUnbonded }
