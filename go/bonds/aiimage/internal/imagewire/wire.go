package imagewire

import (
	"encoding/base64"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const MaxReferenceBytes = 20 << 20

func Transport(base string, timeout time.Duration, client httpclient.Client) (vendorwire.Transport, error) {
	if client == nil {
		var err error
		client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: timeout, MaxResponseBytes: 64 << 20, RejectRedirects: true})
		if err != nil {
			return vendorwire.Transport{}, err
		}
	}
	return vendorwire.New(base, timeout, client)
}

func ValidPrompt(prompt string) bool {
	return len(prompt) <= 64<<10 && strings.TrimSpace(prompt) != "" && utf8.ValidString(prompt)
}

func ValidResponseFormat(format aiimage.ResponseFormat) bool {
	return format == "" || format == aiimage.URL || format == aiimage.Base64
}

func Dimensions(value string) (int, int, bool) {
	a, b, found := strings.Cut(value, "x")
	if !found || len(a) > 5 || len(b) > 5 {
		return 0, 0, false
	}
	w, errW := strconv.Atoi(a)
	h, errH := strconv.Atoi(b)
	return w, h, errW == nil && errH == nil && w > 0 && h > 0
}

func Decode(image aiimage.Reference) ([]byte, string, error) {
	if image.URL != "" || len(image.Data) > 0 && image.Base64 != "" {
		return nil, "", aiimage.ErrInput
	}
	data := image.Data
	if image.Base64 != "" {
		if len(image.Base64) > base64.StdEncoding.EncodedLen(MaxReferenceBytes) {
			return nil, "", aiimage.ErrInput
		}
		var err error
		data, err = base64.StdEncoding.DecodeString(image.Base64)
		if err != nil {
			return nil, "", aiimage.ErrInput
		}
	}
	if len(data) == 0 || len(data) > MaxReferenceBytes {
		return nil, "", aiimage.ErrInput
	}
	mime := MIMEType(data)
	if mime == "" {
		return nil, "", aiimage.ErrInput
	}
	return data, mime, nil
}

func MIMEType(data []byte) string {
	mime := http.DetectContentType(data)
	switch mime {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return mime
	default:
		return ""
	}
}

func AddMultipartImage(form *multipart.Writer, name string, reference aiimage.Reference, requiredMIME string) error {
	data, mime, err := Decode(reference)
	if err != nil || requiredMIME != "" && mime != requiredMIME {
		return aiimage.ErrInput
	}
	part, err := form.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="` + name + `"; filename="` + name + `.` + strings.TrimPrefix(mime, "image/") + `"`},
		"Content-Type":        {mime},
	})
	if err != nil {
		return err
	}
	_, err = part.Write(data)
	return err
}

func PublicHTTPS(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	ip := net.ParseIP(host)
	return host != "localhost" && !strings.HasSuffix(host, ".internal") && !strings.HasSuffix(host, ".local") &&
		(ip == nil || ip.IsGlobalUnicast() && !ip.IsPrivate())
}

type WireImage struct {
	URL    string              `json:"url"`
	Base64 string              `json:"b64_json"`
	Prompt string              `json:"revised_prompt"`
	Error  *struct{ Code any } `json:"error"`
}

func Images(name string, wire []WireImage) (aiimage.Result, error) {
	result := aiimage.Result{Model: name, Images: make([]aiimage.Generated, 0, len(wire))}
	for _, item := range wire {
		if item.Error != nil {
			continue
		}
		image := aiimage.Generated{RevisedPrompt: item.Prompt}
		if PublicHTTPS(item.URL) {
			image.URL = item.URL
		}
		image.Base64 = item.Base64
		if image.URL != "" || image.Base64 != "" {
			result.Images = append(result.Images, image)
		}
	}
	if len(result.Images) == 0 {
		return aiimage.Result{}, aiimage.ErrNoImages
	}
	return result, nil
}
