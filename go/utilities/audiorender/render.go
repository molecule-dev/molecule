// Package audiorender mixes a scoped session into WAV, MP3, or FLAC.
package audiorender

import (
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
	WAV  Format = "wav"
	MP3  Format = "mp3"
	FLAC Format = "flac"
)

var (
	ErrOptions           = errors.New("audio render: invalid session or options")
	ErrPath              = errors.New("audio render: file is outside the allowed media or output directory")
	ErrRender            = errors.New("audio render: could not complete the mix")
	ErrFFmpegUnavailable = errors.New("audio render: ffmpeg was not found. Install ffmpeg or configure FFMPEG_PATH")
)

type Clip struct {
	ID           string  `json:"id,omitempty"`
	AudioURL     string  `json:"audioUrl"`
	StartTime    float64 `json:"startTime"`
	Duration     float64 `json:"duration"`
	SourceOffset float64 `json:"sourceOffset,omitempty"`
}

type Effect struct {
	Kind   string         `json:"kind"`
	Params map[string]any `json:"params,omitempty"`
}

type Channel struct {
	ID      string   `json:"id"`
	Label   string   `json:"label,omitempty"`
	Clips   []Clip   `json:"clips"`
	Volume  *float64 `json:"volume,omitempty"`
	Pan     float64  `json:"pan,omitempty"`
	Muted   bool     `json:"muted,omitempty"`
	Effects []Effect `json:"effects,omitempty"`
}

type Session struct {
	Channels     []Channel `json:"channels"`
	Duration     float64   `json:"duration"`
	MasterVolume *float64  `json:"masterVolume,omitempty"`
}

type Options struct {
	Format     Format `json:"format,omitempty"`
	SampleRate int    `json:"sampleRate,omitempty"`
	Channels   int    `json:"channels,omitempty"`
	Bitrate    string `json:"bitrate,omitempty"`
	OutputPath string `json:"-"`
	// AllowRemoteSources enables the configured opener for a trusted Go caller.
	AllowRemoteSources bool `json:"-"`
}

type Config struct {
	MediaRoot      string
	OutputRoot     string
	FFmpeg         string
	Timeout        time.Duration
	MaxOutputBytes int64
	MaxRemoteBytes int64
	// OpenRemote authorizes and opens remote media, including any redirect destinations.
	OpenRemote func(context.Context, *url.URL) (io.ReadCloser, error)
}

type Renderer struct {
	media, output, binary string
	timeout               time.Duration
	maxOutputBytes        int64
	maxRemoteBytes        int64
	openRemote            func(context.Context, *url.URL) (io.ReadCloser, error)
}

func Open(config Config) (*Renderer, error) {
	output, err := directory(config.OutputRoot)
	if err != nil {
		return nil, err
	}
	media, err := directory(config.MediaRoot)
	if err != nil {
		return nil, err
	}
	if config.FFmpeg == "" {
		config.FFmpeg = os.Getenv("FFMPEG_PATH")
		if config.FFmpeg == "" {
			config.FFmpeg = "ffmpeg"
		}
	}
	if config.Timeout < 0 || config.MaxOutputBytes < 0 || config.MaxOutputBytes > 1<<30 ||
		config.MaxRemoteBytes < 0 || config.MaxRemoteBytes > 1<<30 {
		return nil, ErrOptions
	}
	if config.Timeout == 0 {
		config.Timeout = 10 * time.Minute
	}
	if config.MaxOutputBytes == 0 {
		config.MaxOutputBytes = 128 << 20
	}
	if config.MaxRemoteBytes == 0 {
		config.MaxRemoteBytes = 128 << 20
	}
	return &Renderer{media: media, output: output, binary: config.FFmpeg, timeout: config.Timeout,
		maxOutputBytes: config.MaxOutputBytes, maxRemoteBytes: config.MaxRemoteBytes, openRemote: config.OpenRemote}, nil
}

func directory(raw string) (string, error) {
	if raw == "" || !plainPath(raw) {
		return "", ErrPath
	}
	absolute, err := filepath.Abs(raw)
	if err != nil {
		return "", ErrPath
	}
	real, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return "", ErrPath
	}
	if info, err := os.Stat(real); err != nil || !info.IsDir() {
		return "", ErrPath
	}
	return real, nil
}

var channelID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
var bitrate = regexp.MustCompile(`^(?:[3-9][0-9]|[12][0-9]{2}|3[01][0-9]|320)k$`)
var scheme = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*:`)
var demuxers = map[string]string{".wav": "wav", ".mp3": "mp3", ".flac": "flac", ".ogg": "ogg", ".opus": "ogg", ".m4a": "mov", ".aac": "aac"}

func plainPath(value string) bool {
	if value == "" || strings.HasPrefix(value, "-") || strings.ContainsFunc(value, func(r rune) bool { return r < 32 || r == 127 }) {
		return false
	}
	for _, segment := range strings.Split(strings.ReplaceAll(value, "\\", "/"), "/") {
		if segment == ".." {
			return false
		}
	}
	return true
}

func under(root, candidate string) bool {
	relative, err := filepath.Rel(root, candidate)
	return err == nil && relative != "." && filepath.IsLocal(relative)
}

func (r *Renderer) source(value string) (string, string, error) {
	if !plainPath(value) || scheme.MatchString(strings.TrimPrefix(value, filepath.VolumeName(value))) {
		return "", "", ErrPath
	}
	if !filepath.IsAbs(value) {
		value = filepath.Join(r.media, value)
	}
	if !under(r.media, value) {
		return "", "", ErrPath
	}
	real, err := filepath.EvalSymlinks(value)
	if err != nil || !under(r.media, real) {
		return "", "", ErrPath
	}
	if info, err := os.Stat(real); err != nil || !info.Mode().IsRegular() {
		return "", "", ErrPath
	}
	demuxer := demuxers[strings.ToLower(filepath.Ext(real))]
	if demuxer == "" {
		return "", "", ErrPath
	}
	return real, demuxer, nil
}

func normalize(options Options) (Options, error) {
	if options.Format == "" {
		options.Format = MP3
	}
	if options.SampleRate == 0 {
		options.SampleRate = 44100
	}
	if options.Channels == 0 {
		options.Channels = 2
	}
	if options.Format != MP3 && options.Format != WAV && options.Format != FLAC || options.SampleRate < 8000 || options.SampleRate > 192000 ||
		options.Channels < 1 || options.Channels > 2 {
		return Options{}, ErrOptions
	}
	if options.Format == MP3 {
		if options.Bitrate == "" {
			options.Bitrate = "192k"
		}
		if !bitrate.MatchString(options.Bitrate) {
			return Options{}, ErrOptions
		}
	}
	return options, nil
}

func within(value, minimum, maximum float64) bool { return value >= minimum && value <= maximum }
func numeric(value float64) string                { return strconv.FormatFloat(value, 'f', -1, 64) }

func gain(value *float64) float64 {
	if value == nil {
		return 1
	}
	return *value
}

func effectParam(parameters map[string]any, keys []string, fallback, minimum, maximum float64) (float64, error) {
	for _, key := range keys {
		item := parameters[key]
		if item == nil {
			continue
		}
		value, err := effectNumber(item)
		if err != nil || !within(value, minimum, maximum) {
			return 0, ErrOptions
		}
		return value, nil
	}
	return fallback, nil
}

func effectNumber(item any) (float64, error) {
	switch value := item.(type) {
	case float64:
		return value, nil
	case int:
		return float64(value), nil
	case json.Number:
		return value.Float64()
	case string:
		return strconv.ParseFloat(value, 64)
	default:
		return 0, ErrOptions
	}
}

func effectGain(parameters map[string]any) (string, error) {
	value := parameters["gain"]
	if value == nil {
		value = parameters["value"]
	}
	if value == nil {
		return "", nil
	}
	if text, ok := value.(string); ok && strings.HasSuffix(text, "dB") {
		decibels, err := strconv.ParseFloat(strings.TrimSuffix(text, "dB"), 64)
		if err != nil || math.IsInf(decibels, 0) || !within(math.Pow(10, decibels/20), 0, 16) {
			return "", ErrOptions
		}
		return numeric(decibels) + "dB", nil
	}
	gain, err := effectNumber(value)
	if err != nil || !within(gain, 0, 16) {
		return "", ErrOptions
	}
	return numeric(gain), nil
}

func effects(channel Channel) ([]string, error) {
	post := []string{}
	if value := gain(channel.Volume); value != 1 {
		post = append(post, "volume="+numeric(value))
	}
	if channel.Pan != 0 {
		post = append(post, fmt.Sprintf("pan=stereo|c0=%.4f*c0|c1=%.4f*c1", 1-channel.Pan, 1+channel.Pan))
	}
	for _, effect := range channel.Effects {
		switch effect.Kind {
		case "gain":
			value, err := effectGain(effect.Params)
			if err != nil {
				return nil, err
			}
			if value != "" {
				post = append(post, "volume="+value)
			}
		case "lowpass", "highpass":
			value, err := effectParam(effect.Params, []string{"frequency", "f"}, 1000, 1, 96000)
			if err != nil {
				return nil, err
			}
			post = append(post, effect.Kind+"=f="+numeric(value))
		case "reverb":
			delay, delayErr := effectParam(effect.Params, []string{"delays"}, 60, 1, 90000)
			decay, decayErr := effectParam(effect.Params, []string{"decays"}, 0.4, 0, 1)
			if delayErr != nil || decayErr != nil {
				return nil, ErrOptions
			}
			post = append(post, "aecho=0.8:0.9:"+numeric(delay)+":"+numeric(decay))
		}
	}
	return post, nil
}

type Command struct {
	Args              []string
	FilterGraph       string
	OutputStreamLabel string
}

// Build validates local sources and produces argv for a single bounded FFmpeg invocation.
// Render and Jobs accept authorized remote sources by first staging them as files.
func (r *Renderer) Build(session Session, options Options, destination string) (Command, error) {
	return r.build(session, options, destination, func(value string, _ bool) (string, string, error) {
		return r.source(value)
	})
}

func (r *Renderer) build(session Session, options Options, destination string, resolve func(string, bool) (string, string, error)) (Command, error) {
	options, err := normalize(options)
	if err != nil || !within(session.Duration, 0, 21600) || !within(gain(session.MasterVolume), 0, 16) || len(session.Channels) > 64 {
		return Command{}, ErrOptions
	}
	if options.Format == WAV && session.Duration*float64(2*options.SampleRate*options.Channels)+128 > float64(r.maxOutputBytes) {
		return Command{}, ErrOptions
	}
	if !plainPath(destination) || !filepath.IsAbs(destination) || !under(r.output, destination) {
		return Command{}, ErrPath
	}
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-n", "-filter_complex_threads", "1"}
	filters, mixes := []string{}, []string{}
	seen := map[string]bool{}
	input, rate := 0, options.SampleRate
	for channelIndex, channel := range session.Channels {
		if !channelID.MatchString(channel.ID) || seen[channel.ID] || !within(channel.Pan, -1, 1) || !within(gain(channel.Volume), 0, 16) ||
			len(channel.Clips) > 128 || len(channel.Effects) > 32 {
			return Command{}, ErrOptions
		}
		seen[channel.ID] = true
		post, err := effects(channel)
		if err != nil {
			return Command{}, err
		}
		var clips []string
		for _, clip := range channel.Clips {
			if !within(clip.StartTime, 0, 21600) || !within(clip.Duration, 0, 21600) || !within(clip.SourceOffset, 0, 21600) {
				return Command{}, ErrOptions
			}
			active := !channel.Muted && clip.Duration > 0 && clip.StartTime < session.Duration
			if active && input >= 256 {
				return Command{}, ErrOptions
			}
			file, demuxer, err := resolve(clip.AudioURL, active)
			if err != nil {
				return Command{}, err
			}
			if !active {
				continue
			}
			args = append(args, "-protocol_whitelist", "file", "-f", demuxer, "-i", file)
			label := fmt.Sprintf("[clip%d]", input)
			trim := fmt.Sprintf("atrim=start=%s:end=%s,asetpts=PTS-STARTPTS,aformat=sample_rates=%d", numeric(clip.SourceOffset), numeric(clip.SourceOffset+clip.Duration), rate)
			// The published worker places clips on whole-millisecond boundaries.
			if delay := int64(math.Round(clip.StartTime * 1000)); delay > 0 {
				trim += fmt.Sprintf(",adelay=%d:all=1", delay)
			}
			filters = append(filters, fmt.Sprintf("[%d:a]%s%s", input, trim, label))
			clips = append(clips, label)
			input++
		}
		if len(clips) == 0 {
			continue
		}
		mix := fmt.Sprintf("[channel%d]", channelIndex)
		filters = append(filters, mixFilter(clips, post, mix))
		mixes = append(mixes, mix)
	}
	const label = "[audio_output]"
	if len(mixes) == 0 {
		args = append(args, "-f", "lavfi", "-i", fmt.Sprintf("anullsrc=r=%d:cl=stereo", rate))
		mixes = []string{"[0:a]"}
	}
	var master []string
	if volume := gain(session.MasterVolume); volume != 1 {
		master = append(master, "volume="+numeric(volume))
	}
	master = append(master, "apad", "atrim=duration="+numeric(session.Duration))
	filters = append(filters, mixFilter(mixes, master, label))
	graph := strings.Join(filters, ";")
	args = append(args, "-filter_complex", graph, "-map", label, "-ar", strconv.Itoa(rate), "-ac", strconv.Itoa(options.Channels),
		"-map_metadata", "-1", "-threads", "1")
	switch options.Format {
	case WAV:
		args = append(args, "-c:a", "pcm_s16le", "-f", "wav")
	case FLAC:
		args = append(args, "-c:a", "flac", "-f", "flac")
	case MP3:
		args = append(args, "-c:a", "libmp3lame", "-b:a", options.Bitrate, "-f", "mp3")
	}
	return Command{Args: append(args, "-fs", strconv.FormatInt(r.maxOutputBytes, 10), destination), FilterGraph: graph, OutputStreamLabel: label}, nil
}

func (r *Renderer) remoteResolver(ctx context.Context, allowed bool, work string) func(string, bool) (string, string, error) {
	remaining := r.maxRemoteBytes
	index := 0
	return func(value string, active bool) (string, string, error) {
		if !strings.Contains(value, "://") {
			return r.source(value)
		}
		if !allowed || r.openRemote == nil || len(value) > 4096 {
			return "", "", ErrPath
		}
		target, err := url.Parse(value)
		if err != nil || target.Hostname() == "" || target.User != nil || target.Fragment != "" ||
			target.Scheme != "http" && target.Scheme != "https" || strings.ContainsAny(target.Path, "\x00\t\r\n\\") {
			return "", "", ErrPath
		}
		ext := strings.ToLower(path.Ext(target.Path))
		demuxer := demuxers[ext]
		if demuxer == "" {
			return "", "", ErrPath
		}
		if work == "" || !active {
			// Enqueue validates the URL without opening it. Inactive clips need no input.
			return "", demuxer, nil
		}
		name := filepath.Join(work, fmt.Sprintf("input-%03d%s", index, ext))
		index++
		if err := r.copyRemote(ctx, target, name, &remaining); err != nil {
			return "", "", err
		}
		return name, demuxer, nil
	}
}

func (r *Renderer) copyRemote(ctx context.Context, target *url.URL, name string, remaining *int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if *remaining == 0 {
		return ErrPath
	}
	input, err := r.openRemote(ctx, target)
	if input != nil {
		defer input.Close()
	}
	if err != nil || input == nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrPath
	}
	file, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return ErrRender
	}
	written, copyErr := io.Copy(file, io.LimitReader(remoteInput{ctx: ctx, Reader: input}, *remaining+1))
	closeErr := file.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	if copyErr != nil || closeErr != nil || written == 0 || written > *remaining {
		return ErrPath
	}
	*remaining -= written
	return nil
}

type remoteInput struct {
	ctx context.Context
	io.Reader
}

func (input remoteInput) Read(buffer []byte) (int, error) {
	if err := input.ctx.Err(); err != nil {
		return 0, err
	}
	return input.Reader.Read(buffer)
}

func mixFilter(inputs, post []string, output string) string {
	base := "anull"
	if len(inputs) > 1 {
		base = fmt.Sprintf("amix=inputs=%d:duration=longest:dropout_transition=0", len(inputs))
	}
	if len(post) != 0 {
		base += "," + strings.Join(post, ",")
	}
	return strings.Join(inputs, "") + base + output
}

// Render publishes a complete file inside the configured output root.
func (r *Renderer) Render(ctx context.Context, session Session, options Options) (string, error) {
	staged, err := r.stage(ctx, session, options)
	if err != nil {
		return "", err
	}
	defer staged.discard()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := staged.publish(); err != nil {
		return "", err
	}
	return staged.output, nil
}

type stagedAudio struct {
	work      string
	temporary string
	output    string
}

func (staged stagedAudio) discard() {
	if staged.work != "" {
		// The staging directory is owned by this render and has no public output.
		_ = os.RemoveAll(staged.work)
	}
}

func (staged stagedAudio) publish() error {
	if err := os.Link(staged.temporary, staged.output); err != nil {
		return ErrRender
	}
	return nil
}

func (r *Renderer) stage(ctx context.Context, session Session, options Options) (stagedAudio, error) {
	options, err := normalize(options)
	if err != nil {
		return stagedAudio{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	output := options.OutputPath
	if output != "" {
		if !plainPath(output) || scheme.MatchString(strings.TrimPrefix(output, filepath.VolumeName(output))) {
			return stagedAudio{}, ErrPath
		}
		if !filepath.IsAbs(output) {
			output = filepath.Join(r.output, output)
		}
		parent, err := filepath.EvalSymlinks(filepath.Dir(output))
		if err != nil || parent != r.output && !under(r.output, parent) || filepath.Ext(output) != "."+string(options.Format) {
			return stagedAudio{}, ErrPath
		}
		output = filepath.Join(parent, filepath.Base(output))
	}
	work, err := os.MkdirTemp(r.output, "go-audio-*")
	if err != nil {
		return stagedAudio{}, ErrRender
	}
	temporary := filepath.Join(work, "output")
	if output == "" {
		output = work + "." + string(options.Format)
	}
	staged := stagedAudio{work: work, temporary: temporary, output: output}
	ready := false
	defer func() {
		if !ready {
			staged.discard()
		}
	}()
	command, err := r.build(session, options, temporary, r.remoteResolver(ctx, options.AllowRemoteSources, work))
	if err != nil {
		return stagedAudio{}, err
	}
	ffmpeg := exec.CommandContext(ctx, r.binary, command.Args...)
	ffmpeg.Dir = r.media
	ffmpeg.Env = []string{"LANG=C", "LC_ALL=C", "PATH=" + os.Getenv("PATH")}
	ffmpeg.Stdout, ffmpeg.Stderr = io.Discard, io.Discard
	if err := ffmpeg.Run(); err != nil {
		if ctx.Err() != nil {
			return stagedAudio{}, ctx.Err()
		}
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			return stagedAudio{}, ErrFFmpegUnavailable
		}
		return stagedAudio{}, ErrRender
	}
	if ctx.Err() != nil {
		return stagedAudio{}, ctx.Err()
	}
	if info, err := os.Lstat(temporary); err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() >= r.maxOutputBytes ||
		os.Chmod(temporary, 0600) != nil {
		return stagedAudio{}, ErrRender
	}
	ready = true
	return staged, nil
}
