// Package hls builds local HLS streams and adaptive variants using FFmpeg.
package hls

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/mediastreaming"
)

var (
	ErrInput     = errors.New("hls: a readable media stream or absolute local file is required")
	ErrTranscode = errors.New("hls: FFmpeg processing failed")
	ErrSegment   = errors.New("hls: stream or segment identifier is invalid")
	ErrSize      = errors.New("hls: media exceeds the configured size limit")
)

const allowedFormats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,mpeg,avi,mp3,flac,wav,ogg"

type Config struct {
	FFmpegPath      string
	OutputBasePath  string
	SegmentDuration float64
	HLSVersion      int
	MaxInputBytes   int64
	MaxSegmentBytes int64
	Timeout         time.Duration
}

type Provider struct {
	config Config
	root   *os.Root
	owned  bool
	mu     sync.RWMutex
	paths  map[string]string
}

var _ mediastreaming.Provider = (*Provider)(nil)

func Open(config Config) (*Provider, error) {
	if config.FFmpegPath == "" {
		config.FFmpegPath = "ffmpeg"
	}
	path, err := exec.LookPath(config.FFmpegPath)
	if err != nil {
		return nil, errors.New("hls: FFmpeg executable is unavailable")
	}
	config.FFmpegPath = path
	if config.SegmentDuration == 0 {
		config.SegmentDuration = 6
	}
	if config.HLSVersion == 0 {
		config.HLSVersion = 3
	}
	if config.MaxInputBytes == 0 {
		config.MaxInputBytes = 512 << 20
	}
	if config.MaxSegmentBytes == 0 {
		config.MaxSegmentBytes = 128 << 20
	}
	if config.Timeout == 0 {
		config.Timeout = 3 * time.Minute
	}
	if !validDuration(config.SegmentDuration) || config.SegmentDuration < 1 || config.SegmentDuration > 120 ||
		config.HLSVersion < 1 || config.HLSVersion > 20 || config.Timeout < 0 ||
		config.MaxInputBytes < 1 || config.MaxInputBytes >= 1<<50 || config.MaxSegmentBytes < 1 || config.MaxSegmentBytes >= 1<<50 {
		return nil, errors.New("hls: invalid provider limits")
	}
	owned := config.OutputBasePath == ""
	if owned {
		config.OutputBasePath, err = os.MkdirTemp("", "molecule-hls-*")
	} else {
		config.OutputBasePath, err = filepath.Abs(config.OutputBasePath)
		if err == nil {
			err = os.MkdirAll(config.OutputBasePath, 0700)
		}
	}
	if err != nil {
		return nil, errors.New("hls: could not initialize output directory")
	}
	root, err := os.OpenRoot(config.OutputBasePath)
	if err != nil {
		if owned {
			_ = os.RemoveAll(config.OutputBasePath)
		}
		return nil, errors.New("hls: could not open output directory")
	}
	return &Provider{config: config, root: root, owned: owned, paths: make(map[string]string)}, nil
}

func (p *Provider) options(options mediastreaming.StreamOptions) (float64, string, error) {
	if options.Protocol != "" && options.Protocol != mediastreaming.HLS {
		return 0, "", errors.New("hls: unsupported streaming protocol")
	}
	duration := options.SegmentDuration
	if duration == 0 {
		duration = p.config.SegmentDuration
	}
	if !validDuration(duration) || duration < 1 || duration > 120 {
		return 0, "", errors.New("hls: invalid target segment duration")
	}
	output := options.OutputPath
	if filepath.IsAbs(output) {
		var err error
		output, err = filepath.Rel(p.config.OutputBasePath, output)
		if err != nil || !filepath.IsLocal(output) {
			return 0, "", errors.New("hls: output must stay inside the provider base directory")
		}
	}
	if output != "" && output != "." && !filepath.IsLocal(output) {
		return 0, "", errors.New("hls: output must stay inside the provider base directory")
	}
	return duration, output, nil
}

func (p *Provider) CreateStream(ctx context.Context, input mediastreaming.Input, options mediastreaming.StreamOptions) (mediastreaming.Manifest, error) {
	duration, output, err := p.options(options)
	if err != nil {
		return mediastreaming.Manifest{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, p.config.Timeout)
	defer cancel()
	stage, media, err := p.stage(ctx, input)
	if err != nil {
		return mediastreaming.Manifest{}, err
	}
	defer os.RemoveAll(stage)
	if err := p.run(ctx, media, stage, duration, []string{"-codec", "copy"}); err != nil {
		return mediastreaming.Manifest{}, err
	}
	id := "hls-" + strings.ToLower(rand.Text())
	playlist, err := os.Open(filepath.Join(stage, "index.m3u8"))
	if err != nil {
		return mediastreaming.Manifest{}, ErrTranscode
	}
	segments, total, err := loadSegments(playlist, id, duration)
	_ = playlist.Close()
	if err != nil {
		return mediastreaming.Manifest{}, err
	}
	if err := p.publish(ctx, stage, media, output, id); err != nil {
		return mediastreaming.Manifest{}, err
	}
	return mediastreaming.Manifest{ID: id, Protocol: mediastreaming.HLS, ManifestURI: "/" + id + "/index.m3u8", Duration: total, Segments: segments}, nil
}

var encoderName = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,63}$`)

func videoEncoder(codec string) string {
	switch codec {
	case "", "h264":
		return "libx264"
	case "hevc", "h265":
		return "libx265"
	}
	if encoderName.MatchString(codec) {
		return codec
	}
	return ""
}

func (p *Provider) Transcode(ctx context.Context, input mediastreaming.Input, profiles []mediastreaming.Profile) (mediastreaming.TranscodeResult, error) {
	if len(profiles) == 0 || len(profiles) > 12 {
		return mediastreaming.TranscodeResult{}, errors.New("hls: supply between 1 and 12 transcode profiles")
	}
	encoders := make(map[string]string, len(profiles))
	for _, profile := range profiles {
		encoder := videoEncoder(profile.Codec)
		if !validComponent(profile.Name) || encoders[profile.Name] != "" || encoder == "" ||
			profile.Width < 2 || profile.Width > 7680 || profile.Height < 2 || profile.Height > 4320 ||
			profile.Width%2 != 0 || profile.Height%2 != 0 ||
			profile.VideoBitrate < 1 || profile.VideoBitrate > 300_000_000 || profile.AudioBitrate < 1 || profile.AudioBitrate > 2_000_000 {
			return mediastreaming.TranscodeResult{}, errors.New("hls: invalid adaptive profile")
		}
		encoders[profile.Name] = encoder
	}
	ctx, cancel := context.WithTimeout(ctx, p.config.Timeout)
	defer cancel()
	stage, media, err := p.stage(ctx, input)
	if err != nil {
		return mediastreaming.TranscodeResult{}, err
	}
	defer os.RemoveAll(stage)
	id := "hls-" + strings.ToLower(rand.Text())
	result := mediastreaming.TranscodeResult{ID: id, MasterManifestURI: "/" + id + "/master.m3u8", Variants: make([]mediastreaming.Variant, 0, len(profiles))}
	for _, profile := range profiles {
		dir := filepath.Join(stage, profile.Name)
		if err := os.Mkdir(dir, 0700); err != nil {
			return mediastreaming.TranscodeResult{}, ErrTranscode
		}
		args := []string{"-c:v", encoders[profile.Name], "-pix_fmt", "yuv420p", "-b:v", strconv.Itoa(profile.VideoBitrate), "-c:a", "aac", "-b:a", strconv.Itoa(profile.AudioBitrate),
			"-vf", fmt.Sprintf("scale=%d:%d", profile.Width, profile.Height), "-force_key_frames", fmt.Sprintf("expr:gte(t,n_forced*%f)", p.config.SegmentDuration)}
		if err := p.run(ctx, media, dir, p.config.SegmentDuration, args); err != nil {
			return mediastreaming.TranscodeResult{}, err
		}
		result.Variants = append(result.Variants, mediastreaming.Variant{Profile: profile.Name, URI: "/" + id + "/" + profile.Name + "/index.m3u8",
			Width: profile.Width, Height: profile.Height, Bitrate: profile.VideoBitrate})
	}
	master, err := GenerateMasterPlaylist(result.Variants)
	if err != nil {
		return mediastreaming.TranscodeResult{}, err
	}
	if err := os.WriteFile(filepath.Join(stage, "master.m3u8"), []byte(master), 0600); err != nil {
		return mediastreaming.TranscodeResult{}, ErrTranscode
	}
	if err := p.publish(ctx, stage, media, "", id); err != nil {
		return mediastreaming.TranscodeResult{}, err
	}
	return result, nil
}

func (p *Provider) run(ctx context.Context, input, output string, duration float64, encoding []string) error {
	args := []string{"-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "2", "-protocol_whitelist", "file", "-format_whitelist", allowedFormats, "-i", input}
	args = append(args, encoding...)
	args = append(args, "-threads", "2", "-start_number", "0", "-hls_time", strconv.FormatFloat(duration, 'f', -1, 64),
		"-hls_list_size", "0", "-hls_playlist_type", "vod", "-hls_segment_filename", filepath.Join(output, "seg-%03d.ts"), "-f", "hls", filepath.Join(output, "index.m3u8"))
	err := exec.CommandContext(ctx, p.config.FFmpegPath, args...).Run()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		return errors.Join(ErrTranscode, err)
	}
	return nil
}

func (p *Provider) stage(ctx context.Context, input mediastreaming.Input) (stage, media string, retErr error) {
	if input.Reader != nil && input.Path != "" || input.Reader == nil && input.Path == "" {
		return "", "", ErrInput
	}
	reader := input.Reader
	if input.Path != "" {
		if !filepath.IsAbs(input.Path) || strings.Contains(input.Path, "://") {
			return "", "", ErrInput
		}
		info, err := os.Stat(input.Path)
		if err != nil || !info.Mode().IsRegular() {
			return "", "", ErrInput
		}
		if info.Size() > p.config.MaxInputBytes {
			return "", "", ErrSize
		}
		file, err := os.Open(input.Path)
		if err != nil {
			return "", "", ErrInput
		}
		defer file.Close()
		reader = file
	}
	dir, err := os.MkdirTemp(p.config.OutputBasePath, ".staged-hls-*")
	if err != nil {
		return "", "", ErrTranscode
	}
	defer func() {
		if retErr != nil {
			_ = os.RemoveAll(dir)
		}
	}()
	name := filepath.Join(dir, "input.media")
	destination, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", "", ErrTranscode
	}
	size, err := io.Copy(destination, io.LimitReader(contextReader{ctx, reader}, p.config.MaxInputBytes+1))
	if err := errors.Join(err, destination.Close()); err != nil {
		return "", "", err
	}
	if size > p.config.MaxInputBytes {
		return "", "", ErrSize
	}
	if size == 0 {
		return "", "", ErrInput
	}
	return dir, name, nil
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(buffer)
}

func (p *Provider) publish(ctx context.Context, stage, media, output, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Remove(media); err != nil {
		return ErrTranscode
	}
	if output != "" && output != "." {
		if err := p.root.MkdirAll(output, 0700); err != nil {
			return ErrTranscode
		}
	}
	destination := filepath.Join(output, id)
	if err := p.root.Rename(filepath.Base(stage), destination); err != nil {
		return ErrTranscode
	}
	if err := ctx.Err(); err != nil {
		_ = p.root.RemoveAll(destination)
		return err
	}
	if output != "" && output != "." {
		p.mu.Lock()
		p.paths[id] = destination
		p.mu.Unlock()
	}
	return nil
}

func (p *Provider) GenerateManifest(segments []mediastreaming.Segment, opts mediastreaming.StreamOptions) (string, error) {
	target, _, err := p.options(opts)
	if err != nil {
		return "", err
	}
	return GenerateMediaPlaylist(segments, PlaylistOptions{Version: p.config.HLSVersion, TargetDuration: int(math.Ceil(target))})
}

func (p *Provider) GetSegment(ctx context.Context, streamID string, index int) ([]byte, error) {
	if !validComponent(streamID) || !strings.HasPrefix(streamID, "hls-") || index < 0 || index >= 100_000 {
		return nil, ErrSegment
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	dir := p.paths[streamID]
	p.mu.RUnlock()
	if dir == "" {
		dir = streamID
	}
	segment, err := p.root.Open(filepath.Join(dir, fmt.Sprintf("seg-%03d.ts", index)))
	if err != nil {
		return nil, err
	}
	defer segment.Close()
	data, err := io.ReadAll(io.LimitReader(contextReader{ctx, segment}, p.config.MaxSegmentBytes+1))
	if err == nil && int64(len(data)) > p.config.MaxSegmentBytes {
		return nil, ErrSize
	}
	return data, err
}

func (p *Provider) Close() error {
	err := p.root.Close()
	if p.owned {
		err = errors.Join(err, os.RemoveAll(p.config.OutputBasePath))
	}
	return err
}
