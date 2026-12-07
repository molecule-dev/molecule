package s3

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"path"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/deploytarget"
)

const maxPathUnits = 800

func InvalidSitePath(name string) error {
	if !strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") || !utf8.ValidString(name) || len(utf16.Encode([]rune(name))) > maxPathUnits {
		return deploytarget.ErrInput
	}
	for _, r := range name {
		if r < 32 || r == 127 || r == '\\' {
			return deploytarget.ErrInput
		}
	}
	for segment := range strings.SplitSeq(name[1:], "/") {
		if segment == "" || segment == "." || segment == ".." {
			return deploytarget.ErrInput
		}
	}
	return nil
}

var contentTypes = map[string]string{
	".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8", ".cjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json", ".map": "application/json",
	".xml": "application/xml", ".rss": "application/rss+xml", ".atom": "application/atom+xml", ".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
	".ico": "image/x-icon", ".bmp": "image/bmp", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
	".eot": "application/vnd.ms-fontobject", ".wasm": "application/wasm", ".mp3": "audio/mpeg", ".wav": "audio/wav",
	".ogg": "audio/ogg", ".mp4": "video/mp4", ".webm": "video/webm", ".pdf": "application/pdf", ".zip": "application/zip",
}

func ContentTypeFor(name, supplied string) string {
	if supplied = strings.TrimSpace(supplied); supplied != "" {
		return supplied
	}
	base := path.Base(name)
	if ext := path.Ext(base); len(ext) < len(base) {
		if known := contentTypes[strings.ToLower(ext)]; known != "" {
			return known
		}
	}
	return "application/octet-stream"
}

func (p *Provider) validate(req deploytarget.Request) (string, deploytarget.Manifest, int64, error) {
	if !idPattern.MatchString(req.SiteID) || !idPattern.MatchString(req.ReleaseID) || len(req.Files) == 0 {
		return "", deploytarget.Manifest{}, 0, deploytarget.ErrInput
	}
	root := p.prefix + req.SiteID + "/" + req.ReleaseID + "/"
	manifest := deploytarget.Manifest{Format: deploytarget.StaticManifestFormat, SiteID: req.SiteID, ReleaseID: req.ReleaseID,
		Routing: req.Routing, Files: make(map[string]deploytarget.ManifestEntry, len(req.Files))}
	if base := req.Routing.BasePath; base != nil {
		trimmed := strings.TrimRight(strings.TrimSpace(*base), "/")
		switch {
		case trimmed == "":
			manifest.Routing.BasePath = nil
		case InvalidSitePath(trimmed) != nil:
			return "", deploytarget.Manifest{}, 0, fmt.Errorf("%w: invalid base path", deploytarget.ErrInput)
		default:
			manifest.Routing.BasePath = &trimmed
		}
	}
	if manifest.Routing.UnmatchedPaths == "" {
		manifest.Routing.UnmatchedPaths = deploytarget.NotFound
	}
	if manifest.Routing.UnmatchedPaths != deploytarget.ServeIndex && manifest.Routing.UnmatchedPaths != deploytarget.NotFound {
		return "", deploytarget.Manifest{}, 0, fmt.Errorf("%w: invalid unmatched-path behavior", deploytarget.ErrInput)
	}
	var total int64
	for _, asset := range req.Files {
		if InvalidSitePath(asset.Path) != nil || len(root)+len("files")+len(asset.Path) > 1024 || int64(len(asset.Body)) > 5<<30 || strings.ContainsAny(asset.ContentType, "\x00\r\n") {
			return "", deploytarget.Manifest{}, 0, fmt.Errorf("%w: invalid file path, type, or length", deploytarget.ErrInput)
		}
		if _, exists := manifest.Files[asset.Path]; exists {
			return "", deploytarget.Manifest{}, 0, fmt.Errorf("%w: duplicate file path", deploytarget.ErrInput)
		}
		size := int64(len(asset.Body))
		total += size
		digest := sha256.Sum256(asset.Body)
		manifest.Files[asset.Path] = deploytarget.ManifestEntry{ContentType: ContentTypeFor(asset.Path, asset.ContentType), Size: size, ETag: hex.EncodeToString(digest[:16])}
	}
	if _, exists := manifest.Files["/index.html"]; !exists {
		return "", deploytarget.Manifest{}, 0, fmt.Errorf("%w: build output requires /index.html", deploytarget.ErrInput)
	}
	return root, manifest, total, nil
}

func (p *Provider) publicURL(key string) string {
	segments := strings.Split(key, "/")
	for i, segment := range segments {
		segments[i] = strings.ReplaceAll(url.QueryEscape(segment), "+", "%20")
	}
	return p.public + "/" + strings.Join(segments, "/")
}
