// Package webcrypto matches the versioned field format of Molecule's Web Crypto AES bond.
package webcrypto

import (
	"errors"
	"regexp"

	"github.com/molecule-dev/molecule/go/bonds/encryption/aes"
	"github.com/molecule-dev/molecule/go/core/encryption"
)

type Key struct {
	Version uint16
	Key     string
}

type Config struct {
	Algorithm  string
	Key        string
	KeyVersion *uint16
	PriorKeys  []Key
}

type Provider struct{ aes *aes.Provider }

var errUnconfigured = errors.New("webcrypto: configure an AES key before use")

var _ encryption.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Algorithm != "" && config.Algorithm != "aes-256-gcm" {
		return nil, errors.New("webcrypto: only AES-256-GCM is supported")
	}
	previous := make(map[uint16]string, len(config.PriorKeys))
	for _, entry := range config.PriorKeys {
		if _, exists := previous[entry.Version]; exists {
			return nil, errors.New("webcrypto: duplicate prior key version")
		}
		previous[entry.Version] = entry.Key
	}
	provider, err := aes.New(aes.Config{Key: config.Key, Version: config.KeyVersion, PriorKeys: previous})
	if err != nil {
		return nil, err
	}
	return &Provider{provider}, nil
}

var wireCiphertext = regexp.MustCompile(`^v[0-9]{1,5}:[0-9a-f]{24}:[0-9a-f]{32}:(?:[0-9a-f]{2})*$`)

func (p *Provider) Encrypt(plaintext, associatedData string) (string, error) {
	if p == nil || p.aes == nil {
		return "", errUnconfigured
	}
	return p.aes.Encrypt(plaintext, associatedData)
}

func (p *Provider) Decrypt(ciphertext, associatedData string) (string, error) {
	if p == nil || p.aes == nil {
		return "", errUnconfigured
	}
	if !wireCiphertext.MatchString(ciphertext) {
		return "", errors.New("webcrypto: invalid AES ciphertext format")
	}
	return p.aes.Decrypt(ciphertext, associatedData)
}

func (*Provider) Hash(data string) string { return new(aes.Provider).Hash(data) }

func (*Provider) Verify(data, digest string) bool { return new(aes.Provider).Verify(data, digest) }

func (p *Provider) Rotate(oldKey, newKey string) error {
	if p == nil || p.aes == nil {
		return errUnconfigured
	}
	return p.aes.Rotate(oldKey, newKey)
}
