// Package uploads defines storage for streamed application uploads.
package uploads

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// Category is the upload provider bond category.
const Category = "uploads"

// ErrMissing denotes an upload that does not exist in this provider.
var ErrMissing = errors.New("uploads: file was not found")

// ErrAborted distinguishes cancellation from a transport or storage failure.
var ErrAborted = errors.New("uploads: upload was aborted")

// ErrActiveType denotes an untrusted browser-executable content type.
var ErrActiveType = errors.New("uploads: active content types are disabled")

// ErrTooLarge denotes an upload above its configured size bound.
var ErrTooLarge = errors.New("uploads: file exceeds the configured size limit")

// Refusal is a public refusal a route can report without exposing storage details.
type Refusal struct {
	Status   int
	ErrorKey string
	MIMEType string
}

func (e *Refusal) Error() string {
	return fmt.Sprintf("Files of type %s cannot be uploaded.", e.MIMEType)
}
func (e *Refusal) Unwrap() error { return ErrActiveType }

func BlockedTypeRefusal(mediaType string, allowActiveTypes bool) *Refusal {
	if allowActiveTypes || !BlockedType(mediaType) {
		return nil
	}
	return &Refusal{Status: http.StatusUnsupportedMediaType, ErrorKey: "uploads.error.fileTypeBlocked", MIMEType: BaseType(mediaType)}
}

// File describes the stored object and its original request metadata.
type File struct {
	ID       string `json:"id"`
	Field    string `json:"fieldname"`
	Filename string `json:"filename"`
	Encoding string `json:"encoding"`
	MIMEType string `json:"mimetype"`
	Size     int64  `json:"size"`
	Uploaded bool   `json:"uploaded"`
	Location string `json:"location,omitempty"`
}

// Input supplies a file stream and declared metadata.
type Input struct {
	Body             io.Reader
	Field            string
	Filename         string
	Encoding         string
	MIMEType         string
	AllowActiveTypes bool
}

// Provider stores files under minted opaque IDs. Canceling the upload context
// aborts the upload and cleans up any committed object from that attempt.
type Provider interface {
	Upload(context.Context, Input) (File, error)
	Get(context.Context, string) (io.ReadCloser, error)
	Delete(context.Context, string) error
	Ping(context.Context) error
	Close() error
}

// Aborter cleans up an upload after the provider has returned an opaque ID.
// Cancel the upload context to stop a call that is still in progress.
type Aborter interface {
	Abort(context.Context, string) error
}

// AbortUpload uses an upload provider's cleanup when present, or removes the
// object identified by the provider's returned ID.
func AbortUpload(ctx context.Context, provider Provider, id string) error {
	if aborter, ok := provider.(Aborter); ok {
		return aborter.Abort(ctx, id)
	}
	return provider.Delete(ctx, id)
}

// Inspector checks whether a stored ID exists without reading its contents.
type Inspector interface {
	Exists(context.Context, string) (bool, error)
}

func BaseType(mediaType string) string {
	mediaType, _, _ = strings.Cut(mediaType, ";")
	return strings.ToLower(strings.TrimSpace(mediaType))
}

// BlockedType reports browser-executable MIME types, including parameters and variants.
func BlockedType(mediaType string) bool {
	mediaType = BaseType(mediaType)
	switch mediaType {
	case "text/html", "application/xml", "text/xml":
		return true
	}
	_, subtype, ok := strings.Cut(mediaType, "/")
	if !ok {
		subtype = mediaType
	}
	return strings.HasSuffix(subtype, "+xml") || strings.Contains(subtype, "javascript") ||
		strings.Contains(subtype, "ecmascript") || strings.Contains(subtype, "jscript") ||
		strings.Contains(subtype, "livescript")
}
