package channelwire

import (
	"errors"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/webhook"
)

var graphVersion = regexp.MustCompile(`^v[0-9]+\.[0-9]+$`)

func GraphEndpoint(base, version string) (string, string, error) {
	if base == "" {
		base = "https://graph.facebook.com"
	}
	if version == "" {
		version = "v22.0"
	}
	if !graphVersion.MatchString(version) {
		return "", "", errors.New("channel: invalid Graph API version")
	}
	return base, "/" + version, nil
}

func VerifyMeta(headers http.Header, raw, secret []byte) bool {
	signature := strings.TrimSpace(Header(headers, "X-Hub-Signature-256"))
	if !strings.HasPrefix(signature, "sha256=") || len(raw) > channel.MaxInboundBytes {
		return false
	}
	return webhook.Verify(raw, secret, strings.TrimPrefix(signature, "sha256="))
}

func MediaType(attachment channel.Attachment, fallback string) string {
	for _, kind := range []string{"image", "video", "audio"} {
		if strings.HasPrefix(strings.ToLower(attachment.ContentType), kind+"/") {
			return kind
		}
	}
	switch strings.ToLower(filepath.Ext(attachment.Filename)) {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp":
		return "image"
	case ".mp4", ".mov", ".webm", ".avi", ".mkv", ".3gp":
		return "video"
	case ".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac", ".amr":
		return "audio"
	default:
		return fallback
	}
}
