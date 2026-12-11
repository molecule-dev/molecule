// Package videorender composes bounded local timelines into MP4 and WebM.
package videorender

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type Format string

const (
	MP4  Format = "mp4"
	WebM Format = "webm"
)

var (
	ErrTimeline          = errors.New("video render: invalid timeline or options")
	ErrPath              = errors.New("video render: file is outside the approved media or output directory")
	ErrRender            = errors.New("video render: could not complete the composition")
	ErrFFmpegUnavailable = errors.New("video render: ffmpeg was not found. Install ffmpeg or configure FFMPEG_PATH")
)

type Resolution struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

type Clip struct {
	ID          string   `json:"id"`
	Source      string   `json:"source"`
	Start       float64  `json:"start"`
	Duration    float64  `json:"duration"`
	SourceStart float64  `json:"sourceStart,omitempty"`
	Volume      *float64 `json:"volume,omitempty"`
	Muted       bool     `json:"muted,omitempty"`
}

type Effect struct {
	ID       string             `json:"id"`
	Kind     string             `json:"kind"`
	Start    float64            `json:"start"`
	Duration float64            `json:"duration"`
	Params   map[string]float64 `json:"params,omitempty"`
}

type Track struct {
	ID      string   `json:"id"`
	Kind    string   `json:"kind"`
	Clips   []Clip   `json:"clips"`
	Effects []Effect `json:"effects,omitempty"`
	Volume  *float64 `json:"volume,omitempty"`
	Muted   bool     `json:"muted,omitempty"`
}

type Timeline struct {
	Duration   float64    `json:"duration"`
	Resolution Resolution `json:"resolution"`
	FPS        float64    `json:"fps"`
	Tracks     []Track    `json:"tracks"`
	Background string     `json:"background,omitempty"`
}

type Options struct {
	Format     Format      `json:"format,omitempty"`
	Resolution *Resolution `json:"resolution,omitempty"`
	FPS        float64     `json:"fps,omitempty"`
	Codec      string      `json:"codec,omitempty"`
	CRF        *int        `json:"crf,omitempty"`
	OutputPath string      `json:"-"`
	// AllowRemoteSources lets trusted Go callers use Config.OpenRemote for this render.
	AllowRemoteSources bool `json:"-"`
}

type Config struct {
	MediaRoot      string
	OutputRoot     string
	FFmpeg         string
	FFprobe        string
	Timeout        time.Duration
	MaxInputBytes  int64
	MaxOutputBytes int64
	// OpenRemote authorizes and opens remote media, including any redirect destinations.
	OpenRemote func(context.Context, *url.URL) (io.ReadCloser, error)
}

type Renderer struct{ config Config }

func Open(config Config) (*Renderer, error) {
	for _, location := range []*string{&config.MediaRoot, &config.OutputRoot} {
		if *location == "" {
			return nil, ErrPath
		}
		path, err := filepath.Abs(*location)
		if err != nil {
			return nil, ErrPath
		}
		root, err := os.OpenRoot(path)
		if err != nil {
			return nil, ErrPath
		}
		root.Close()
		*location = path
	}
	if config.FFmpeg == "" {
		config.FFmpeg = os.Getenv("FFMPEG_PATH")
		if config.FFmpeg == "" {
			config.FFmpeg = "ffmpeg"
		}
	}
	if config.FFprobe == "" {
		config.FFprobe = "ffprobe"
	}
	if config.Timeout < 0 || config.MaxInputBytes < 0 || config.MaxInputBytes > 4<<30 || config.MaxOutputBytes < 0 || config.MaxOutputBytes > 1<<30 {
		return nil, ErrTimeline
	}
	if config.Timeout == 0 {
		config.Timeout = 10 * time.Minute
	}
	if config.MaxInputBytes == 0 {
		config.MaxInputBytes = 384 << 20
	}
	if config.MaxOutputBytes == 0 {
		config.MaxOutputBytes = 128 << 20
	}
	return &Renderer{config: config}, nil
}

var safeName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.+@-]{0,191}$`)
var backgroundColor = regexp.MustCompile(`^#[a-fA-F0-9]{6}$`)
var containers = map[string]string{".mp4": "mov", ".mov": "mov", ".m4v": "mov", ".m4a": "mov", ".webm": "matroska", ".mkv": "matroska", ".wav": "wav", ".mp3": "mp3", ".flac": "flac", ".ogg": "ogg", ".opus": "ogg"}

type source struct {
	name, container string
	video, audio    bool
}

func (r *Renderer) mediaName(relative string) (string, string, error) {
	if filepath.IsAbs(relative) {
		var err error
		relative, err = filepath.Rel(r.config.MediaRoot, relative)
		if err != nil {
			return "", "", ErrPath
		}
	}
	if len(relative) > 2048 || !filepath.IsLocal(relative) {
		return "", "", ErrPath
	}
	for _, segment := range strings.Split(filepath.ToSlash(relative), "/") {
		if !safeName.MatchString(segment) {
			return "", "", ErrPath
		}
	}
	ext := strings.ToLower(filepath.Ext(relative))
	if containers[ext] == "" {
		return "", "", ErrPath
	}
	return relative, ext, nil
}

func (r *Renderer) remoteSource(raw string, allowed bool) (*url.URL, string, error) {
	if !allowed || r.config.OpenRemote == nil || len(raw) > 4096 {
		return nil, "", ErrPath
	}
	target, err := url.Parse(raw)
	if err != nil || target.Hostname() == "" || target.User != nil || target.Fragment != "" ||
		target.Scheme != "http" && target.Scheme != "https" || strings.ContainsAny(target.Path, "\x00\t\r\n\\") {
		return nil, "", ErrPath
	}
	ext := strings.ToLower(path.Ext(target.Path))
	if containers[ext] == "" {
		return nil, "", ErrPath
	}
	return target, ext, nil
}

func (r *Renderer) checkSources(timeline Timeline, options Options) error {
	root, err := os.OpenRoot(r.config.MediaRoot)
	if err != nil {
		return ErrPath
	}
	defer root.Close()
	seen := make(map[string]bool)
	remaining := r.config.MaxInputBytes
	for _, track := range timeline.Tracks {
		for _, clip := range track.Clips {
			if strings.Contains(clip.Source, "://") {
				if _, _, err := r.remoteSource(clip.Source, options.AllowRemoteSources); err != nil {
					return err
				}
				continue
			}
			name, _, err := r.mediaName(clip.Source)
			if err != nil {
				return err
			}
			if seen[name] {
				continue
			}
			info, err := root.Stat(name)
			if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > remaining {
				return ErrPath
			}
			remaining -= info.Size()
			seen[name] = true
		}
	}
	return nil
}

func (r *Renderer) snapshot(ctx context.Context, root *os.Root, temp, reference string, index int, budget *int64, options Options) (source, error) {
	if err := ctx.Err(); err != nil {
		return source{}, err
	}
	if *budget <= 0 {
		return source{}, ErrPath
	}
	var input io.ReadCloser
	var ext string
	if strings.Contains(reference, "://") {
		target, remoteExt, err := r.remoteSource(reference, options.AllowRemoteSources)
		if err != nil {
			return source{}, err
		}
		input, err = r.config.OpenRemote(ctx, target)
		if err != nil || input == nil {
			if input != nil {
				_ = input.Close()
			}
			if ctx.Err() != nil {
				return source{}, ctx.Err()
			}
			return source{}, ErrPath
		}
		ext = remoteExt
	} else {
		relative, localExt, err := r.mediaName(reference)
		if err != nil {
			return source{}, err
		}
		file, err := root.Open(relative)
		if err != nil {
			return source{}, ErrPath
		}
		if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > *budget {
			_ = file.Close()
			return source{}, ErrPath
		}
		input, ext = file, localExt
	}
	defer input.Close()
	name := filepath.Join(temp, fmt.Sprintf("input-%03d%s", index, ext))
	copy, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return source{}, ErrRender
	}
	n, err := io.Copy(copy, io.LimitReader(contextReader{ctx, input}, *budget+1))
	closeErr := copy.Close()
	if err != nil || closeErr != nil || n == 0 || n > *budget {
		if ctx.Err() != nil {
			return source{}, ctx.Err()
		}
		return source{}, ErrPath
	}
	*budget -= n
	return r.probe(ctx, name, containers[ext])
}

type contextReader struct {
	ctx context.Context
	io.Reader
}

func (r contextReader) Read(data []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(data)
}

func (r *Renderer) probe(ctx context.Context, name, container string) (source, error) {
	args := []string{"-v", "error", "-protocol_whitelist", "file", "-f", container}
	if container == "mov" {
		args = append(args, "-enable_drefs", "0")
	}
	args = append(args, "-show_entries", "stream=codec_type", "-of", "json", name)
	command := mediaCommand(ctx, r.config.FFprobe, args...)
	stdout, err := command.StdoutPipe()
	if err != nil {
		return source{}, ErrRender
	}
	if err := command.Start(); err != nil {
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			return source{}, ErrFFmpegUnavailable
		}
		return source{}, ErrRender
	}
	data, err := io.ReadAll(io.LimitReader(stdout, 128<<10))
	stdout.Close()
	if waitErr := command.Wait(); err != nil || waitErr != nil {
		if ctx.Err() != nil {
			return source{}, ctx.Err()
		}
		return source{}, ErrRender
	}
	var report struct {
		Streams []struct {
			Type string `json:"codec_type"`
		} `json:"streams"`
	}
	if json.Unmarshal(data, &report) != nil {
		return source{}, ErrRender
	}
	result := source{name: name, container: container}
	for _, stream := range report.Streams {
		result.audio = result.audio || stream.Type == "audio"
		result.video = result.video || stream.Type == "video"
	}
	return result, nil
}

func mediaCommand(ctx context.Context, executable string, args ...string) *exec.Cmd {
	command := exec.CommandContext(ctx, executable, args...)
	command.Env = []string{"LANG=C", "LC_ALL=C", "PATH=" + os.Getenv("PATH")}
	command.Stderr = io.Discard
	return command
}

func normalize(timeline Timeline, options Options) (Timeline, Options, error) {
	if options.Format == "" {
		options.Format = MP4
	}
	if options.Codec == "" {
		options.Codec = "libx264"
		if options.Format == WebM {
			options.Codec = "libvpx-vp9"
		}
	}
	limit := 51
	if options.Codec == "libvpx" || options.Codec == "libvpx-vp9" || options.Codec == "libaom-av1" {
		limit = 63
	}
	if !(options.Format == MP4 && (options.Codec == "libx264" || options.Codec == "libx265" || options.Codec == "libaom-av1") ||
		options.Format == WebM && (options.Codec == "libvpx" || options.Codec == "libvpx-vp9" || options.Codec == "libaom-av1")) ||
		options.CRF != nil && (*options.CRF < 0 || *options.CRF > limit) {
		return Timeline{}, Options{}, ErrTimeline
	}
	if options.Resolution != nil {
		timeline.Resolution = *options.Resolution
	}
	if options.FPS != 0 {
		timeline.FPS = options.FPS
	}
	if timeline.FPS == 0 {
		timeline.FPS = 30
	}
	if timeline.Background == "" {
		timeline.Background = "#000000"
	}
	if !within(timeline.Duration, 0.01, 86400) || !(timeline.FPS > 0 && timeline.FPS <= 240) || !validSize(timeline.Resolution) ||
		len(timeline.Tracks) > 32 || !backgroundColor.MatchString(timeline.Background) {
		return Timeline{}, Options{}, ErrTimeline
	}
	return timeline, options, nil
}

func within(value, low, high float64) bool { return value >= low && value <= high }
func number(value float64) string          { return strconv.FormatFloat(value, 'f', -1, 64) }

func validSize(size Resolution) bool {
	return size.Width >= 2 && size.Height >= 2 && size.Width <= 8192 && size.Height <= 8192 && size.Width%2 == 0 && size.Height%2 == 0
}

func (r *Renderer) Render(ctx context.Context, timeline Timeline, options Options) (string, error) {
	return r.render(ctx, timeline, options, nil)
}

func (r *Renderer) render(ctx context.Context, timeline Timeline, options Options, progress func(float64)) (string, error) {
	timeline, options, err := normalize(timeline, options)
	if err != nil {
		return "", err
	}
	name := options.OutputPath
	if filepath.IsAbs(name) {
		name, err = filepath.Rel(r.config.OutputRoot, name)
		if err != nil {
			return "", ErrPath
		}
	}
	if !safeName.MatchString(name) || strings.ToLower(filepath.Ext(name)) != "."+string(options.Format) {
		return "", ErrPath
	}
	ctx, cancel := context.WithTimeout(ctx, r.config.Timeout)
	defer cancel()
	root, err := os.OpenRoot(r.config.MediaRoot)
	if err != nil {
		return "", ErrPath
	}
	defer root.Close()
	temp, err := os.MkdirTemp(r.config.OutputRoot, "go-video-")
	if err != nil {
		return "", ErrRender
	}
	defer os.RemoveAll(temp)
	args, err := r.arguments(ctx, root, temp, timeline, options)
	if err != nil {
		return "", err
	}
	if progress != nil {
		args = append([]string{"-progress", "pipe:1", "-nostats"}, args...)
	}
	staged := filepath.Join(temp, "render."+string(options.Format))
	args = append(args, "-fs", strconv.FormatInt(r.config.MaxOutputBytes, 10), "-f", string(options.Format), staged)
	command := mediaCommand(ctx, r.config.FFmpeg, args...)
	if err := runComposition(command, timeline.Duration, progress); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			return "", ErrFFmpegUnavailable
		}
		return "", ErrRender
	}
	info, err := os.Stat(staged)
	if err != nil || info.Size() <= 0 || info.Size() >= r.config.MaxOutputBytes {
		return "", ErrRender
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	final := filepath.Join(r.config.OutputRoot, name)
	if err := os.Link(staged, final); err != nil {
		return "", ErrPath
	}
	return final, nil
}

var ffmpegTimePattern = regexp.MustCompile(`time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)`)

// ParseFFmpegProgressSeconds extracts the most recent `time=HH:MM:SS.SS` timestamp from FFmpeg stderr.
func ParseFFmpegProgressSeconds(chunk string) (float64, bool) {
	matches := ffmpegTimePattern.FindAllStringSubmatch(chunk, -1)
	if len(matches) == 0 {
		return 0, false
	}
	last := matches[len(matches)-1]
	hours, hErr := strconv.ParseFloat(last[1], 64)
	minutes, mErr := strconv.ParseFloat(last[2], 64)
	seconds, sErr := strconv.ParseFloat(last[3], 64)
	if hErr != nil || mErr != nil || sErr != nil {
		return 0, false
	}
	total := hours*3600 + minutes*60 + seconds
	if math.IsNaN(total) || math.IsInf(total, 0) {
		return 0, false
	}
	return total, true
}

func runComposition(command *exec.Cmd, seconds float64, progress func(float64)) error {
	if progress == nil {
		return command.Run()
	}
	output, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	if err := command.Start(); err != nil {
		output.Close()
		return err
	}
	lines := bufio.NewScanner(output)
	for lines.Scan() {
		if value, ok := strings.CutPrefix(lines.Text(), "out_time_us="); ok {
			if elapsed, err := strconv.ParseFloat(value, 64); err == nil && within(elapsed, 0, seconds*1e6) {
				progress(min(0.99, elapsed/(seconds*1e6)))
			}
		}
	}
	output.Close()
	return errors.Join(lines.Err(), command.Wait())
}
