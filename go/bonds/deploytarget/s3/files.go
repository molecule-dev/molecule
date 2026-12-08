package s3

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/deploytarget"
)

const maxPathUnits = 800

type pathProblem string

func (p pathProblem) Error() string { return string(p) }
func (pathProblem) Unwrap() error   { return deploytarget.ErrInput }

// InvalidSitePath reports why a site-relative asset path cannot be published.
func InvalidSitePath(name string) error {
	switch {
	case !strings.HasPrefix(name, "/"):
		return pathProblem(`must start with "/"`)
	case !utf8.ValidString(name):
		return pathProblem("is not valid UTF-8")
	case len(name) > maxPathUnits*utf8.UTFMax || len(utf16.Encode([]rune(name))) > maxPathUnits:
		return pathProblem("is longer than 800 characters")
	case strings.HasSuffix(name, "/"):
		return pathProblem("names a directory, not a file")
	case strings.ContainsRune(name, '\\'):
		return pathProblem("contains a backslash")
	}
	for _, r := range name {
		if r < 32 || r == 127 {
			return pathProblem("contains a control character")
		}
	}
	for segment := range strings.SplitSeq(name[1:], "/") {
		if segment == "" || segment == "." || segment == ".." {
			return pathProblem(`contains an empty, "." or ".." segment`)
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

// The JavaScript encodeURIComponent contract leaves these path characters unescaped.
var publicPathEscapes = strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")

func ContentTypeFor(name, supplied string) string {
	if supplied = strings.TrimFunc(supplied, siteSpace); supplied != "" {
		return supplied
	}
	base := name[strings.LastIndexByte(name, '/')+1:]
	if dot := strings.LastIndexByte(base, '.'); dot > 0 {
		if known := contentTypes[strings.ToLower(base[dot:])]; known != "" {
			return known
		}
	}
	return "application/octet-stream"
}

func siteSpace(char rune) bool { return char == '\uFEFF' || char != '\u0085' && unicode.IsSpace(char) }

func (p *Provider) validate(req deploytarget.Request) (string, deploytarget.Manifest, int64, error) {
	if !idPattern.MatchString(req.SiteID) || !idPattern.MatchString(req.ReleaseID) || len(req.Files) == 0 {
		return "", deploytarget.Manifest{}, 0, deploytarget.ErrInput
	}
	root := p.prefix + req.SiteID + "/" + req.ReleaseID + "/"
	manifest := deploytarget.Manifest{Format: deploytarget.StaticManifestFormat, SiteID: req.SiteID, ReleaseID: req.ReleaseID,
		Routing: req.Routing, Files: make(map[string]deploytarget.ManifestEntry, len(req.Files))}
	if base := req.Routing.BasePath; base != nil {
		trimmed := strings.TrimRight(strings.TrimFunc(*base, siteSpace), "/")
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
		segments[i] = publicPathEscapes.Replace(url.QueryEscape(segment))
	}
	return p.public + "/" + strings.Join(segments, "/")
}
