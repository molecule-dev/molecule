// Package encrypted authenticates upload streams before storing ciphertext.
package encrypted

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/uploads/internal/stream"
	"github.com/molecule-dev/molecule/go/core/encryption"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const IDPrefix = "enc1."

var (
	ErrEncryptionUnavailable = errors.New("uploads encrypted: stream encryption is not bonded")
	ErrInvalidContext        = errors.New("uploads encrypted: encryption context is invalid")
	ErrContextMismatch       = errors.New("uploads encrypted: file uses a different encryption context")
	ErrInvalidID             = errors.New("uploads encrypted: encrypted upload ID is invalid")
)

type ContextInfo struct {
	Field    string
	Filename string
	MIMEType string
}

type Config struct {
	Inner             uploads.Provider
	Encryption        encryption.StreamingProvider
	Registry          *bond.Registry
	Context           func(ContextInfo) string
	ChunkBytes        int
	MaxPlaintextBytes int64
	CiphertextTempDir string
}

type Provider struct{ config Config }

var _ uploads.Provider = (*Provider)(nil)
var _ uploads.Aborter = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Inner == nil || config.ChunkBytes < 0 || config.MaxPlaintextBytes < 0 || config.MaxPlaintextBytes >= 1<<50 {
		return nil, errors.New("uploads encrypted: storage and valid stream limits are required")
	}
	if config.MaxPlaintextBytes == 0 {
		config.MaxPlaintextBytes = stream.DefaultMaxBytes
	}
	return &Provider{config: config}, nil
}

func (p *Provider) Inner() uploads.Provider { return p.config.Inner }

type ParsedID struct {
	Context string
	InnerID string
}

func validContext(value string) bool {
	return value != "" && len(value) <= 4096 && utf8.ValidString(value)
}

func validID(id string) bool {
	return id != "" && len(id) <= 4096 && utf8.ValidString(id) && !strings.ContainsAny(id, "\x00\r\n")
}

func EncodeID(context, id string) (string, error) {
	if !validContext(context) {
		return "", ErrInvalidContext
	}
	if !validID(id) {
		return "", ErrInvalidID
	}
	return IDPrefix + base64.RawURLEncoding.EncodeToString([]byte(context)) + "." + id, nil
}

func ParseID(id string) (ParsedID, bool) {
	encoded, ok := strings.CutPrefix(id, IDPrefix)
	if !ok {
		return ParsedID{}, false
	}
	aad, inner, ok := strings.Cut(encoded, ".")
	if !ok || len(aad) > base64.RawURLEncoding.EncodedLen(4096) || strings.ContainsAny(aad, "\r\n") || !validID(inner) {
		return ParsedID{}, false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(aad)
	if err != nil || !validContext(string(decoded)) {
		return ParsedID{}, false
	}
	return ParsedID{Context: string(decoded), InnerID: inner}, true
}

func IsEncryptedID(id string) bool {
	_, ok := ParseID(id)
	return ok
}

func (p *Provider) encryption() (encryption.StreamingProvider, error) {
	if p.config.Encryption != nil {
		return p.config.Encryption, nil
	}
	if p.config.Registry != nil {
		if provider, ok := bond.Get[encryption.StreamingProvider](p.config.Registry, encryption.Category); ok {
			return provider, nil
		}
	}
	return nil, ErrEncryptionUnavailable
}

func (p *Provider) Upload(ctx context.Context, input uploads.Input) (uploads.File, error) {
	if err := ctx.Err(); err != nil {
		return uploads.File{}, errors.Join(uploads.ErrAborted, err)
	}
	provider, err := p.encryption()
	if err != nil {
		return uploads.File{}, err
	}
	aad := input.Field
	if p.config.Context != nil {
		aad = p.config.Context(ContextInfo{Field: input.Field, Filename: input.Filename, MIMEType: input.MIMEType})
	}
	if !validContext(aad) {
		return uploads.File{}, ErrInvalidContext
	}
	source, err := stream.Source(ctx, input)
	if err != nil {
		return uploads.File{}, err
	}
	// Finish writing authenticated ciphertext before the inner provider can
	// publish it. The private staging file never contains plaintext.
	ciphertext, err := os.CreateTemp(p.config.CiphertextTempDir, "molecule-ciphertext-*")
	if err != nil {
		return uploads.File{}, errors.New("uploads encrypted: could not stage ciphertext")
	}
	defer os.Remove(ciphertext.Name())
	defer ciphertext.Close()
	limit := &boundedReader{reader: source, remaining: p.config.MaxPlaintextBytes}
	if err := provider.EncryptStream(ctx, ciphertext, limit, encryption.StreamOptions{AssociatedData: aad, ChunkBytes: p.config.ChunkBytes}); err != nil {
		if ctx.Err() != nil {
			return uploads.File{}, errors.Join(uploads.ErrAborted, ctx.Err())
		}
		return uploads.File{}, err
	}
	if _, err := ciphertext.Seek(0, io.SeekStart); err != nil {
		return uploads.File{}, errors.New("uploads encrypted: could not reopen staged ciphertext")
	}
	stored, err := p.config.Inner.Upload(ctx, uploads.Input{Body: ciphertext, Field: input.Field, Filename: input.Filename,
		Encoding: input.Encoding, MIMEType: "application/octet-stream"})
	if ctx.Err() != nil {
		err = errors.Join(err, uploads.ErrAborted, ctx.Err())
	}
	if err != nil {
		return uploads.File{}, errors.Join(err, p.cleanup(ctx, stored.ID))
	}
	if !stored.Uploaded {
		return uploads.File{}, errors.Join(errors.New("uploads encrypted: ciphertext upload was not committed"), p.cleanup(ctx, stored.ID))
	}
	id, err := EncodeID(aad, stored.ID)
	if err != nil {
		return uploads.File{}, errors.Join(err, p.cleanup(ctx, stored.ID))
	}
	stored.ID, stored.Field, stored.Filename, stored.Encoding, stored.MIMEType = id, input.Field, input.Filename, input.Encoding, input.MIMEType
	// Read encrypted content through Get so the application authenticates it.
	stored.Location = ""
	return stored, nil
}

func (p *Provider) cleanup(ctx context.Context, id string) error {
	if id == "" {
		return nil
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return uploads.AbortUpload(cleanup, p.config.Inner, id)
}

type boundedReader struct {
	reader    io.Reader
	remaining int64
}

func (r *boundedReader) Read(buffer []byte) (int, error) {
	if len(buffer) == 0 {
		return 0, nil
	}
	if r.remaining == 0 {
		n, err := r.reader.Read(buffer[:1])
		if n > 0 {
			return 0, uploads.ErrTooLarge
		}
		return 0, err
	}
	n, err := r.reader.Read(buffer[:min(int64(len(buffer)), r.remaining)])
	r.remaining -= int64(n)
	return n, err
}

func (p *Provider) Get(ctx context.Context, id string) (io.ReadCloser, error) {
	return p.GetExpected(ctx, id, nil)
}

// GetExpected checks the file's context before reading ciphertext. Legacy
// plaintext files have no associated data and retain their original behavior.
func (p *Provider) GetExpected(ctx context.Context, id string, expected *string) (io.ReadCloser, error) {
	parsed, encrypted := ParseID(id)
	if !encrypted {
		if strings.HasPrefix(id, IDPrefix) {
			return nil, ErrInvalidID
		}
		return p.config.Inner.Get(ctx, id)
	}
	if expected != nil && *expected != parsed.Context {
		return nil, ErrContextMismatch
	}
	provider, err := p.encryption()
	if err != nil {
		return nil, err
	}
	source, err := p.config.Inner.Get(ctx, parsed.InnerID)
	if err != nil {
		return nil, err
	}
	if source == nil {
		return nil, uploads.ErrMissing
	}
	read, write := io.Pipe()
	decrypt, cancel := context.WithCancel(ctx)
	closeSource := sync.OnceValue(source.Close)
	stop := context.AfterFunc(decrypt, func() {
		_ = closeSource()
		_ = write.CloseWithError(decrypt.Err())
	})
	go func() {
		err := provider.DecryptStream(decrypt, write, source, encryption.StreamOptions{AssociatedData: parsed.Context})
		_ = write.CloseWithError(err)
		stop()
		_ = closeSource()
		cancel()
	}()
	return &plaintext{PipeReader: read, stop: func() error { cancel(); return closeSource() }}, nil
}

type plaintext struct {
	*io.PipeReader
	stop func() error
}

func (p *plaintext) Close() error { return errors.Join(p.PipeReader.Close(), p.stop()) }

func (p *Provider) Delete(ctx context.Context, id string) error {
	inner, err := innerID(id)
	if err != nil {
		return err
	}
	return p.config.Inner.Delete(ctx, inner)
}

// Abort removes ciphertext identified by an encrypted or legacy upload ID.
func (p *Provider) Abort(ctx context.Context, id string) error {
	inner, err := innerID(id)
	if err != nil {
		return err
	}
	return uploads.AbortUpload(ctx, p.config.Inner, inner)
}

func innerID(id string) (string, error) {
	if parsed, ok := ParseID(id); ok {
		return parsed.InnerID, nil
	}
	if strings.HasPrefix(id, IDPrefix) {
		return "", ErrInvalidID
	}
	return id, nil
}

func (p *Provider) Ping(ctx context.Context) error { return p.config.Inner.Ping(ctx) }
func (p *Provider) Close() error                   { return p.config.Inner.Close() }
