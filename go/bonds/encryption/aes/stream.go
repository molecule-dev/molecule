package aes

import (
	"context"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"math"

	"github.com/molecule-dev/molecule/go/core/encryption"
)

const (
	streamMagic  = "MOLAEAD2"
	headerBytes  = 54
	saltStart    = 14
	keyIDStart   = 46
	defaultChunk = 1 << 20
)

func validChunk(size int) bool { return size >= 4<<10 && size <= 16<<20 }

func keyID(key [32]byte) []byte {
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte(encryption.StreamFormat + "/kid"))
	return mac.Sum(nil)[:8]
}

type framing struct {
	cipher cipher.AEAD
	nonce  [nonceSize]byte
	aad    []byte
	tail   []byte
}

func frame(key [32]byte, header []byte, associatedData string) (framing, error) {
	material, err := hkdf.Key(sha256.New, key[:], header[saltStart:keyIDStart], encryption.StreamFormat, 40)
	if err != nil {
		return framing{}, err
	}
	result := framing{cipher: authenticated(material[:32])}
	copy(result.nonce[:8], material[32:])
	result.aad = make([]byte, len(header)+len(associatedData)+5)
	copy(result.aad, header)
	copy(result.aad[len(header):], associatedData)
	result.tail = result.aad[len(result.aad)-5:]
	return result, nil
}

func (f *framing) prepare(counter uint64, final bool) error {
	if counter > math.MaxUint32 {
		return &encryption.StreamError{Code: encryption.StreamOverflow}
	}
	value := uint32(counter)
	binary.BigEndian.PutUint32(f.nonce[8:], value)
	binary.BigEndian.PutUint32(f.tail[:4], value)
	f.tail[4] = 0
	if final {
		f.tail[4] = 1
	}
	return nil
}

// EncryptStream seals chunks using the Molecule v2 authenticated framing.
func (p *Provider) EncryptStream(ctx context.Context, dst io.Writer, src io.Reader, options encryption.StreamOptions) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	version, key, err := p.active()
	if err != nil {
		return &encryption.StreamError{Code: encryption.StreamInternal, Cause: err}
	}
	size := options.ChunkBytes
	if size == 0 {
		size = p.chunkBytes
	}
	if !validChunk(size) {
		return &encryption.StreamError{Code: encryption.StreamInternal}
	}
	header := [headerBytes]byte{}
	copy(header[:], streamMagic)
	binary.BigEndian.PutUint16(header[8:10], version)
	binary.BigEndian.PutUint32(header[10:14], uint32(size))
	rand.Read(header[saltStart:keyIDStart])
	copy(header[keyIDStart:], keyID(key))
	framing, err := frame(key, header[:], options.AssociatedData)
	if err != nil {
		return err
	}
	if err = write(dst, header[:]); err != nil {
		return err
	}
	buffer := make([]byte, size, size+tagSize)
	for counter := uint64(0); ; counter++ {
		if err = ctx.Err(); err != nil {
			return err
		}
		count, readErr := io.ReadFull(src, buffer)
		final := errors.Is(readErr, io.EOF) || errors.Is(readErr, io.ErrUnexpectedEOF)
		if readErr != nil && !final {
			return readErr
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		if err = framing.prepare(counter, final); err != nil {
			return err
		}
		sealed := framing.cipher.Seal(buffer[:0], framing.nonce[:], buffer[:count], framing.aad)
		if err = write(dst, sealed); err != nil {
			return err
		}
		if final {
			return nil
		}
	}
}

// DecryptStream opens each authenticated chunk before emitting it, and requires
// the final chunk to distinguish intact data from a truncated stream.
func (p *Provider) DecryptStream(ctx context.Context, dst io.Writer, src io.Reader, options encryption.StreamOptions) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	header := [headerBytes]byte{}
	if _, err := io.ReadFull(src, header[:]); err != nil {
		return &encryption.StreamError{Code: encryption.StreamBadHeader, Cause: err}
	}
	size := int(binary.BigEndian.Uint32(header[10:14]))
	if string(header[:8]) != streamMagic || !validChunk(size) {
		return &encryption.StreamError{Code: encryption.StreamBadHeader}
	}
	version := binary.BigEndian.Uint16(header[8:10])
	key, exists := p.lookup(version)
	if !exists {
		return &encryption.StreamError{Code: encryption.StreamUnknownKeyVersion}
	}
	if !hmac.Equal(keyID(key), header[keyIDStart:]) {
		return &encryption.StreamError{Code: encryption.StreamUnknownKey}
	}
	framing, err := frame(key, header[:], options.AssociatedData)
	if err != nil {
		return err
	}
	data := make([]byte, size+tagSize)
	for counter := uint64(0); ; counter++ {
		if err = ctx.Err(); err != nil {
			return err
		}
		n, readErr := io.ReadFull(src, data)
		final := errors.Is(readErr, io.EOF) || errors.Is(readErr, io.ErrUnexpectedEOF)
		if readErr != nil && !final {
			return readErr
		}
		if n < tagSize {
			return &encryption.StreamError{Code: encryption.StreamTruncated, Cause: readErr}
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		if err = framing.prepare(counter, final); err != nil {
			return err
		}
		plaintext, err := framing.cipher.Open(data[:0], framing.nonce[:], data[:n], framing.aad)
		if err != nil {
			return &encryption.StreamError{Code: encryption.StreamAuthentication}
		}
		if err = write(dst, plaintext); err != nil {
			return err
		}
		if final {
			return nil
		}
	}
}

func write(dst io.Writer, value []byte) error {
	count, err := dst.Write(value)
	if err == nil && count != len(value) {
		return io.ErrShortWrite
	}
	return err
}
