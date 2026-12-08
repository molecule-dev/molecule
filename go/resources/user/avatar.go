package user

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

const (
	avatarTimeout    = 5 * time.Second
	maxAvatarBytes   = (MaxAvatarLength - 64) * 3 / 4
	maxAvatarFollows = 3
)

var avatarClient = &http.Client{
	Transport: &http.Transport{
		DialContext:         publicnet.Dial(net.DefaultResolver, (&net.Dialer{Timeout: avatarTimeout}).DialContext),
		TLSHandshakeTimeout: avatarTimeout, DisableCompression: true, DisableKeepAlives: true,
		MaxResponseHeaderBytes: 32 << 10,
	},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// FetchAvatarDataURI copies a bounded public HTTPS image into a data URI.
// Fetch failures leave the user's avatar empty and never prevent sign-in.
func FetchAvatarDataURI(ctx context.Context, rawURL string) string {
	return fetchAvatar(ctx, rawURL, avatarClient)
}

func fetchAvatar(ctx context.Context, rawURL string, client *http.Client) string {
	if len(rawURL) > 4096 {
		return ""
	}
	target, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	ctx, stop := context.WithTimeout(ctx, avatarTimeout)
	defer stop()
	for hops := 0; hops <= maxAvatarFollows; hops++ {
		host := strings.ToLower(strings.TrimSuffix(target.Hostname(), "."))
		if target.Scheme != "https" || target.User != nil || target.Opaque != "" || !publicnet.AcceptableHost(host) ||
			strings.HasSuffix(host, ".internal") || strings.HasSuffix(host, ".home.arpa") {
			return ""
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
		if err != nil {
			return ""
		}
		request.Header.Set("Accept", "image/png, image/jpeg, image/gif, image/webp, image/avif")
		response, err := client.Do(request)
		if err != nil {
			return ""
		}
		switch response.StatusCode {
		case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
			target, err = response.Location()
			_ = response.Body.Close()
			if err != nil {
				return ""
			}
		default:
			value := avatarDataURI(response)
			_ = response.Body.Close()
			return value
		}
	}
	return ""
}

func avatarDataURI(response *http.Response) string {
	if response.StatusCode < 200 || response.StatusCode >= 300 || response.ContentLength > maxAvatarBytes {
		return ""
	}
	media, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil {
		return ""
	}
	switch media {
	case "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/avif":
	default:
		return ""
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxAvatarBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxAvatarBytes || !avatarMatches(media, data) {
		return ""
	}
	return "data:" + media + ";base64," + base64.StdEncoding.EncodeToString(data)
}

func avatarMatches(media string, data []byte) bool {
	if media == "image/avif" {
		if len(data) < 16 || !bytes.Equal(data[4:8], []byte("ftyp")) {
			return false
		}
		end := min(len(data), int(binary.BigEndian.Uint32(data[:4])))
		for offset := 8; offset+4 <= end; offset += 4 {
			if offset != 12 && (string(data[offset:offset+4]) == "avif" || string(data[offset:offset+4]) == "avis") {
				return true
			}
		}
		return false
	}
	if media == "image/jpg" {
		media = "image/jpeg"
	}
	return http.DetectContentType(data) == media
}
