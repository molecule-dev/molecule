// Package encryption defines field encryption and authenticated stream contracts.
package encryption

import (
	"context"
	"fmt"
	"io"
)

// Category is the encryption provider bond category.
const Category = "encryption"

// StreamFormat identifies the Molecule chunked AEAD framing.
const StreamFormat = "mol-aead-chunked-v2"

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
