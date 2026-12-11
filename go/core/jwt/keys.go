package jwt

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gofrs/flock"
)

const (
	PrivateKeyFile = "jwt_private_key.pem"
	PublicKeyFile  = "jwt_public_key.pem"
	maxKeyBytes    = 64 << 10
)

var ErrKeyConfiguration = errors.New("JWT: invalid or incomplete key configuration")

// KeyPair omits key material from diagnostic and JSON output.
type KeyPair struct {
	PrivateKey []byte `json:"-"`
	PublicKey  []byte `json:"-"`
}

func (KeyPair) String() string        { return "JWT key pair" }
func (pair KeyPair) GoString() string { return pair.String() }

func GenerateRSAKeyPair() (KeyPair, error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return KeyPair{}, ErrKeyConfiguration
	}
	privateDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return KeyPair{}, ErrKeyConfiguration
	}
	return rsaKeyPair(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privateDER}), nil)
}

// RSAKeyPairFromEnv reads configured PEM keys or loads the persistent application pair.
// Supplying a private key alone derives its public key without touching disk.
func RSAKeyPairFromEnv(ctx context.Context) (KeyPair, error) {
	if err := ctx.Err(); err != nil {
		return KeyPair{}, err
	}
	privateKey, publicKey := os.Getenv("JWT_PRIVATE_KEY"), os.Getenv("JWT_PUBLIC_KEY")
	if privateKey != "" || publicKey != "" {
		return rsaKeyPair([]byte(strings.ReplaceAll(privateKey, `\n`, "\n")), []byte(strings.ReplaceAll(publicKey, `\n`, "\n")))
	}
	directory := os.Getenv("JWT_KEYS_DIR")
	if directory == "" {
		directory = ".keys"
	}
	environment := os.Getenv("NODE_ENV")
	if environment == "" {
		environment = "development"
	}
	if !filepath.IsLocal(environment) || filepath.Base(environment) != environment {
		return KeyPair{}, ErrKeyConfiguration
	}
	return LoadOrCreateRSAKeyPair(ctx, filepath.Join(directory, environment))
}

// LoadOrCreateRSAKeyPair preserves a valid existing pair and repairs a missing public half.
func LoadOrCreateRSAKeyPair(ctx context.Context, directory string) (KeyPair, error) {
	if err := ctx.Err(); err != nil {
		return KeyPair{}, err
	}
	if directory == "" {
		return KeyPair{}, ErrKeyConfiguration
	}
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return KeyPair{}, err
	}
	if info, err := os.Lstat(directory); err != nil || !info.IsDir() || info.Mode().Perm()&0o022 != 0 {
		return KeyPair{}, ErrKeyConfiguration
	}
	const lockFile = ".jwt-keypair.lock"
	lockPath := filepath.Join(directory, lockFile)
	if info, err := os.Lstat(lockPath); err == nil && !info.Mode().IsRegular() || err != nil && !errors.Is(err, fs.ErrNotExist) {
		return KeyPair{}, ErrKeyConfiguration
	}
	lock := flock.New(lockPath, flock.SetPermissions(0o600))
	defer lock.Close()
	locked, err := lock.TryLockContext(ctx, 10*time.Millisecond)
	if err != nil {
		return KeyPair{}, err
	}
	if !locked {
		return KeyPair{}, ErrKeyConfiguration
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return KeyPair{}, err
	}
	defer root.Close()
	privateKey, privateErr := readKey(root, PrivateKeyFile, true)
	publicKey, publicErr := readKey(root, PublicKeyFile, false)
	if errors.Is(privateErr, fs.ErrNotExist) && errors.Is(publicErr, fs.ErrNotExist) {
		pair, err := GenerateRSAKeyPair()
		if err != nil {
			return KeyPair{}, err
		}
		if err := installKey(root, PrivateKeyFile, pair.PrivateKey, 0o600); err != nil {
			return KeyPair{}, err
		}
		privateKey, privateErr = pair.PrivateKey, nil
	}
	if privateErr != nil || publicErr == nil && len(publicKey) == 0 || publicErr != nil && !errors.Is(publicErr, fs.ErrNotExist) {
		return KeyPair{}, ErrKeyConfiguration
	}
	pair, err := rsaKeyPair(privateKey, publicKey)
	if err != nil {
		return KeyPair{}, err
	}
	if errors.Is(publicErr, fs.ErrNotExist) {
		if err := installKey(root, PublicKeyFile, pair.PublicKey, 0o644); err != nil {
			return KeyPair{}, err
		}
	}
	return pair, nil
}

func readKey(root *os.Root, name string, private bool) ([]byte, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || private && info.Mode().Perm()&0o077 != 0 || info.Size() > maxKeyBytes {
		return nil, ErrKeyConfiguration
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxKeyBytes+1))
	if err != nil || len(data) > maxKeyBytes {
		return nil, ErrKeyConfiguration
	}
	return data, nil
}

func installKey(root *os.Root, target string, data []byte, mode fs.FileMode) error {
	name := ".jwt-" + rand.Text()
	file, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	defer root.Remove(name)
	_, writeErr := file.Write(data)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	return root.Link(name, target)
}

func rsaKeyPair(privatePEM, publicPEM []byte) (KeyPair, error) {
	if len(privatePEM) > maxKeyBytes || len(publicPEM) > maxKeyBytes {
		return KeyPair{}, ErrKeyConfiguration
	}
	block, rest := pem.Decode(privatePEM)
	if block == nil || strings.TrimSpace(string(rest)) != "" {
		return KeyPair{}, ErrKeyConfiguration
	}
	var private *rsa.PrivateKey
	switch block.Type {
	case "PRIVATE KEY":
		key, _ := x509.ParsePKCS8PrivateKey(block.Bytes)
		private, _ = key.(*rsa.PrivateKey)
	case "RSA PRIVATE KEY":
		private, _ = x509.ParsePKCS1PrivateKey(block.Bytes)
	}
	if private == nil || private.N.BitLen() < 2048 || private.Validate() != nil {
		return KeyPair{}, ErrKeyConfiguration
	}
	if len(publicPEM) != 0 {
		block, rest = pem.Decode(publicPEM)
		if block == nil || strings.TrimSpace(string(rest)) != "" {
			return KeyPair{}, ErrKeyConfiguration
		}
		var public *rsa.PublicKey
		switch block.Type {
		case "PUBLIC KEY":
			key, _ := x509.ParsePKIXPublicKey(block.Bytes)
			public, _ = key.(*rsa.PublicKey)
		case "RSA PUBLIC KEY":
			public, _ = x509.ParsePKCS1PublicKey(block.Bytes)
		}
		if public == nil || !private.PublicKey.Equal(public) {
			return KeyPair{}, ErrKeyConfiguration
		}
		return KeyPair{PrivateKey: privatePEM, PublicKey: publicPEM}, nil
	}
	publicDER, err := x509.MarshalPKIXPublicKey(&private.PublicKey)
	if err != nil {
		return KeyPair{}, ErrKeyConfiguration
	}
	return KeyPair{PrivateKey: privatePEM, PublicKey: pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: publicDER})}, nil
}
