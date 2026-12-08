// Package stream copies bounded, cancelable upload streams.
package stream

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/uploads"
)

// DefaultMaxBytes limits uploads unless a larger bound is explicitly configured.
const DefaultMaxBytes = 64 << 20

// Copy refuses active content and copies at most limit bytes into staging.
func Copy(ctx context.Context, destination io.Writer, input uploads.Input, limit int64) (int64, error) {
	source, err := Source(ctx, input)
	if err != nil {
		return 0, err
	}
	count, err := io.Copy(destination, io.LimitReader(source, limit+1))
	if ctx.Err() != nil {
		return 0, errors.Join(uploads.ErrAborted, ctx.Err())
	}
	if err != nil {
		return 0, err
	}
	if count > limit {
		return 0, uploads.ErrTooLarge
	}
	return count, nil
}

// Source checks the declared and detected content type before bytes are stored.
func Source(ctx context.Context, input uploads.Input) (io.Reader, error) {
	if err := ctx.Err(); err != nil {
		return nil, errors.Join(uploads.ErrAborted, err)
	}
	if input.Body == nil {
		return nil, errors.New("uploads: a source stream is required")
	}
	if !input.AllowActiveTypes && uploads.BlockedType(input.MIMEType) {
		return nil, uploads.ErrActiveType
	}
	source := bufio.NewReader(contextReader{ctx: ctx, reader: input.Body})
	if !input.AllowActiveTypes {
		head, err := source.Peek(512)
		if err != nil && !errors.Is(err, io.EOF) {
			if ctx.Err() != nil {
				return nil, errors.Join(uploads.ErrAborted, ctx.Err())
			}
			return nil, err
		}
		if uploads.BlockedType(http.DetectContentType(head)) {
			return nil, uploads.ErrActiveType
		}
	}
	return source, nil
}

// File resolves common wire metadata for a completed upload.
func File(id string, input uploads.Input, bytes int64) uploads.File {
	return uploads.File{ID: id, Field: input.Field, Filename: input.Filename,
		Encoding: input.Encoding, MIMEType: input.MIMEType, Size: bytes, Uploaded: true}
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(target []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(target)
}
