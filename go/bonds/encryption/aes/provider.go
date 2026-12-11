// Package aes provides interoperable versioned AES-256-GCM field and stream encryption.
package aes

import (
	cryptoaes "crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/encryption"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const nonceSize = 12
const tagSize = 16

var errUninitialized = errors.New("aes: provider requires a configured key")

// Config defines the current and historical encryption keys.
type Config struct {
	Key        string `json:"-"`
	Version    *uint16
	PriorKeys  map[uint16]string `json:"-"`
	ChunkBytes int
}

func (Config) String() string          { return "AES encryption configuration" }
func (config Config) GoString() string { return config.String() }

// Provider owns a concurrency-safe, versioned encryption keyring.
type Provider struct {
	mu         sync.RWMutex
	keys       map[uint16][32]byte
	current    uint16
	chunkBytes int
}

func (*Provider) String() string            { return "AES encryption provider" }
func (provider *Provider) GoString() string { return provider.String() }

var _ encryption.StreamingProvider = (*Provider)(nil)

// New validates all keys before the application starts using the bond.
func New(cfg Config) (*Provider, error) {
	if cfg.ChunkBytes == 0 {
		cfg.ChunkBytes = DefaultStreamChunkBytes
	}
	if !validChunk(cfg.ChunkBytes) {
		return nil, errors.New("aes: invalid streaming chunk size")
	}
	version := uint16(1)
	if cfg.Version != nil {
		version = *cfg.Version
	}
	key, err := decodeKey(cfg.Key)
	if err != nil {
		return nil, err
	}
	p := &Provider{keys: make(map[uint16][32]byte, len(cfg.PriorKeys)+1), current: version, chunkBytes: cfg.ChunkBytes}
	p.keys[version] = key
	for previous, raw := range cfg.PriorKeys {
		if previous == version {
			return nil, errors.New("aes: prior version duplicates the active version")
		}
		key, err := decodeKey(raw)
		if err != nil {
			return nil, err
		}
		p.keys[previous] = key
	}
	return p, nil
}

func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{Key: "ENCRYPTION_KEY", Description: "AES-256-GCM encryption key encoded as exactly 64 hexadecimal characters."}}
}

// NewFromEnv fills an omitted key from the application's environment.
func NewFromEnv(cfg Config) (*Provider, error) {
	if cfg.Key == "" {
		cfg.Key = os.Getenv("ENCRYPTION_KEY")
	}
	if cfg.Key == "" {
		service := secrets.New(nil)
		_ = service.Register(SecretDefinitions()...)
		return nil, service.NotConfigured("ENCRYPTION_KEY", "encryption")
	}
	return New(cfg)
}

func MissingKeyMessage(version uint16) string {
	return fmt.Sprintf("No encryption key available for key version %d; seed it via priorKeys or do not prune it before re-encrypting its ciphertext", version)
}

func decodeKey(raw string) ([32]byte, error) {
	var key [32]byte
	if len(raw) != hex.EncodedLen(len(key)) {
		return key, errors.New("aes: key must have exactly 64 hexadecimal characters")
	}
	if _, err := hex.Decode(key[:], []byte(raw)); err != nil {
		return [32]byte{}, errors.New("aes: invalid hexadecimal encryption key")
	}
	return key, nil
}

func authenticated(key []byte) cipher.AEAD {
	block, err := cryptoaes.NewCipher(key)
	if err != nil {
		panic("aes: invariant violation in prepared key length")
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		panic("aes: invariant violation constructing GCM")
	}
	return gcm
}

func (p *Provider) active() (uint16, [32]byte, error) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	key, exists := p.keys[p.current]
	if !exists {
		return 0, key, errUninitialized
	}
	return p.current, key, nil
}

func (p *Provider) lookup(version uint16) ([32]byte, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	key, exists := p.keys[version]
	return key, exists
}

// Encrypt seals a field and writes the TypeScript vN:nonce:tag:ciphertext encoding.
func (p *Provider) Encrypt(plaintext, associatedData string) (string, error) {
	version, key, err := p.active()
	if err != nil {
		return "", err
	}
	nonce := [nonceSize]byte{}
	rand.Read(nonce[:])
	sealed := authenticated(key[:]).Seal(nil, nonce[:], []byte(plaintext), []byte(associatedData))
	encrypted, tag := sealed[:len(sealed)-tagSize], sealed[len(sealed)-tagSize:]
	return "v" + strconv.Itoa(int(version)) + ":" + hex.EncodeToString(nonce[:]) + ":" +
		hex.EncodeToString(tag) + ":" + hex.EncodeToString(encrypted), nil
}

// Decrypt opens a field using the key version stored in the ciphertext.
func (p *Provider) Decrypt(ciphertext, associatedData string) (string, error) {
	parts := strings.Split(ciphertext, ":")
	if len(parts) != 4 || !strings.HasPrefix(parts[0], "v") {
		return "", errors.New("aes: malformed ciphertext")
	}
	version, err := strconv.ParseUint(strings.TrimPrefix(parts[0], "v"), 10, 16)
	if err != nil {
		return "", errors.New("aes: malformed key version")
	}
	key, exists := p.lookup(uint16(version))
	if !exists {
		return "", errors.New(MissingKeyMessage(uint16(version)))
	}
	nonce, err := hex.DecodeString(parts[1])
	if err != nil || len(nonce) != nonceSize {
		return "", errors.New("aes: invalid nonce")
	}
	tag, err := hex.DecodeString(parts[2])
	if err != nil || len(tag) != tagSize {
		return "", errors.New("aes: invalid tag")
	}
	block, err := hex.DecodeString(parts[3])
	if err != nil {
		return "", errors.New("aes: invalid ciphertext encoding")
	}
	opened, err := authenticated(key[:]).Open(nil, nonce, append(block, tag...), []byte(associatedData))
	if err != nil {
		return "", errors.New("aes: field authentication failed")
	}
	return string(opened), nil
}

// Hash computes a lowercase SHA-256 digest.
func (p *Provider) Hash(data string) string {
	value := sha256.Sum256([]byte(data))
	return hex.EncodeToString(value[:])
}

// Verify compares digests without a byte-by-byte timing dependency.
func (p *Provider) Verify(data, digest string) bool {
	return subtle.ConstantTimeCompare([]byte(p.Hash(data)), []byte(digest)) == 1
}

// Rotate activates a new version while retaining all existing encryption keys.
func (p *Provider) Rotate(oldKey, newKey string) error {
	nextKey, err := decodeKey(newKey)
	if err != nil {
		return err
	}
	previous, err := decodeKey(oldKey)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	current, exists := p.keys[p.current]
	if !exists {
		return errUninitialized
	}
	if subtle.ConstantTimeCompare(previous[:], current[:]) != 1 {
		return errors.New("aes: old key does not match the active key")
	}
	version := p.current
	for candidate := range p.keys {
		version = max(version, candidate)
	}
	if version == 65535 {
		return errors.New("aes: key version space exhausted")
	}
	p.current = version + 1
	p.keys[p.current] = nextKey
	return nil
}

// Prune removes explicitly unretained historical keys after their data is migrated.
func (p *Provider) Prune(keep []uint16) []uint16 {
	p.mu.Lock()
	defer p.mu.Unlock()
	pruned := make([]uint16, 0)
	for version := range p.keys {
		if version != p.current && !slices.Contains(keep, version) {
			delete(p.keys, version)
			pruned = append(pruned, version)
		}
	}
	slices.Sort(pruned)
	return pruned
}
