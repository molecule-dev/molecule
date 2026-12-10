package hls

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/mediastreaming"
)

type PlaylistOptions struct {
	Version        int
	TargetDuration int
	MediaSequence  int
	PlaylistType   string
}

var segmentFile = regexp.MustCompile(`^seg-[0-9]{3,8}\.ts$`)
var component = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

func validComponent(part string) bool {
	return component.MatchString(part) && part != "." && part != ".."
}

func validURI(raw string) bool {
	if len(raw) == 0 || len(raw) > 8192 || strings.HasPrefix(raw, "#") || strings.ContainsRune(raw, '\\') || strings.IndexFunc(raw, unicode.IsSpace) >= 0 || strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return false
	}
	parsed, err := url.Parse(raw)
	return err == nil && parsed.User == nil && (parsed.Scheme == "" || ((parsed.Scheme == "https" || parsed.Scheme == "http") && parsed.Host != ""))
}

func validDuration(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && value >= 0 && value <= 86400
}

func GenerateMediaPlaylist(segments []mediastreaming.Segment, options PlaylistOptions) (string, error) {
	if options.Version == 0 {
		options.Version = 3
	}
	if options.PlaylistType == "" {
		options.PlaylistType = "vod"
	}
	if options.Version < 1 || options.Version > 20 || options.TargetDuration < 0 || options.MediaSequence < 0 || len(segments) > 100_000 ||
		options.PlaylistType != "vod" && options.PlaylistType != "event" {
		return "", errors.New("hls: invalid media playlist options")
	}
	duration := options.TargetDuration
	for _, segment := range segments {
		if segment.Index < 0 || !validDuration(segment.Duration) || !validURI(segment.URI) {
			return "", errors.New("hls: invalid playlist segment")
		}
		if options.TargetDuration == 0 {
			duration = max(duration, int(math.Ceil(segment.Duration)))
		}
	}
	var playlist strings.Builder
	fmt.Fprintf(&playlist, "#EXTM3U\n#EXT-X-VERSION:%d\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:%d\n#EXT-X-PLAYLIST-TYPE:%s\n",
		options.Version, duration, options.MediaSequence, strings.ToUpper(options.PlaylistType))
	for _, segment := range segments {
		fmt.Fprintf(&playlist, "#EXTINF:%.6f,\n%s\n", segment.Duration, segment.URI)
	}
	playlist.WriteString("#EXT-X-ENDLIST\n")
	return playlist.String(), nil
}

func GenerateMasterPlaylist(variants []mediastreaming.Variant) (string, error) {
	var playlist strings.Builder
	playlist.WriteString("#EXTM3U\n")
	for _, variant := range variants {
		if !validComponent(variant.Profile) || !validURI(variant.URI) || variant.Width < 1 || variant.Height < 1 || variant.Bitrate < 1 {
			return "", errors.New("hls: invalid adaptive variant")
		}
		fmt.Fprintf(&playlist, "#EXT-X-STREAM-INF:BANDWIDTH=%d,RESOLUTION=%dx%d,NAME=\"%s\"\n%s\n",
			variant.Bitrate, variant.Width, variant.Height, variant.Profile, variant.URI)
	}
	return playlist.String(), nil
}

func loadSegments(manifest io.Reader, streamID string, targetDuration float64) ([]mediastreaming.Segment, float64, error) {
	const extinf = "#EXTINF:"
	scanner := bufio.NewScanner(manifest)
	segments := make([]mediastreaming.Segment, 0)
	hasDuration, total := false, 0.0
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if raw, ok := strings.CutPrefix(line, extinf); ok {
			seconds, _, _ := strings.Cut(raw, ",")
			parsed, err := strconv.ParseFloat(seconds, 64)
			if err != nil || !validDuration(parsed) || hasDuration {
				return nil, 0, errors.New("hls: transcoder produced an invalid segment duration")
			}
			hasDuration = true
		} else if line != "" && !strings.HasPrefix(line, "#") {
			if !segmentFile.MatchString(line) || !hasDuration || len(segments) >= 100_000 {
				return nil, 0, errors.New("hls: transcoder produced an invalid segment name")
			}
			expected := fmt.Sprintf("seg-%03d.ts", len(segments))
			if line != expected {
				return nil, 0, errors.New("hls: transcoder produced a mismatched segment number")
			}
			// The HLS provider reports configured durations in its API metadata.
			// Its on-disk playlist keeps the transcoder's measured segment lengths.
			segments = append(segments, mediastreaming.Segment{Index: len(segments), Duration: targetDuration, URI: "/" + streamID + "/" + line})
			total += targetDuration
			hasDuration = false
		}
	}
	if scanner.Err() != nil || hasDuration || len(segments) == 0 {
		return nil, 0, errors.New("hls: transcoder produced an incomplete playlist")
	}
	return segments, total, nil
}
