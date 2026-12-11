package uploads

import (
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

type SendOptions struct {
	Filename string
	MIMEType string
	Inline   bool
	Size     *int64
}

var inlineMedia = regexp.MustCompile(`^(audio|video)/[a-z0-9_.+-]+$`)

func InlineType(mediaType string) bool {
	mediaType = BaseType(mediaType)
	switch mediaType {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "text/plain":
		return true
	default:
		return inlineMedia.MatchString(mediaType)
	}
}

// SendUpload serves a bounded attachment name and closes the file stream.
func SendUpload(w http.ResponseWriter, stream io.ReadCloser, options SendOptions) (err error) {
	if stream == nil {
		return ErrMissing
	}
	defer func() { err = errors.Join(err, stream.Close()) }()
	if options.Size != nil && *options.Size < 0 {
		return errors.New("uploads: response size must be nonnegative")
	}
	mediaType, kind := "application/octet-stream", "attachment"
	if options.Inline && InlineType(options.MIMEType) {
		mediaType, kind = BaseType(options.MIMEType), "inline"
	}
	headers := w.Header()
	headers.Set("Content-Type", mediaType)
	headers.Set("Content-Disposition", contentDisposition(kind, options.Filename))
	headers.Set("X-Content-Type-Options", "nosniff")
	headers.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	if options.Size != nil {
		headers.Set("Content-Length", strconv.FormatInt(*options.Size, 10))
	}
	_, err = io.Copy(w, stream)
	return err
}

func contentDisposition(kind, filename string) string {
	if filename == "" {
		return kind
	}
	name := []rune(strings.ToValidUTF8(filename, "\uFFFD"))
	name = name[:min(200, len(name))]
	var ascii, utf8 strings.Builder
	for _, character := range name {
		if character < 0x20 || character > 0x7e || character == '"' || character == '\\' || character == '%' {
			ascii.WriteByte('_')
		} else {
			ascii.WriteRune(character)
		}
	}
	const hex = "0123456789ABCDEF"
	for _, b := range []byte(string(name)) {
		if b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.IndexByte("-._~", b) >= 0 {
			utf8.WriteByte(b)
		} else {
			utf8.WriteByte('%')
			utf8.WriteByte(hex[b>>4])
			utf8.WriteByte(hex[b&15])
		}
	}
	return kind + `; filename="` + ascii.String() + `"; filename*=UTF-8''` + utf8.String()
}
