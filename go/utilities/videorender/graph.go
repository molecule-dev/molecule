package videorender

import (
	"cmp"
	"context"
	"fmt"
	"math"
	"os"
	"slices"
	"strconv"
	"strings"
)

type compositor struct {
	args    []string
	filters []string
	video   string
	audio   []string
	inputs  int
}

func (r *Renderer) arguments(ctx context.Context, root *os.Root, directory string, timeline Timeline, options Options) ([]string, error) {
	if err := validateTracks(timeline); err != nil {
		return nil, err
	}
	graph := compositor{args: []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-n", "-filter_complex_threads", "1"}, video: "background"}
	graph.filters = append(graph.filters, fmt.Sprintf("color=c=0x%s:s=%dx%d:r=%s:d=%s[background]",
		strings.TrimPrefix(timeline.Background, "#"), timeline.Resolution.Width, timeline.Resolution.Height, number(timeline.FPS), number(timeline.Duration)))
	remaining := r.config.MaxInputBytes
	files := make(map[string]source)
	for _, track := range timeline.Tracks {
		clips := slices.Clone(track.Clips)
		slices.SortStableFunc(clips, func(a, b Clip) int { return cmp.Compare(a.Start, b.Start) })
		for _, clip := range clips {
			media, exists := files[clip.Source]
			if !exists {
				var err error
				media, err = r.snapshot(ctx, root, directory, clip.Source, len(files), &remaining, options)
				if err != nil {
					return nil, err
				}
				files[clip.Source] = media
			}
			if track.Kind == "video" && !media.video || track.Kind == "audio" && !media.audio {
				return nil, ErrTimeline
			}
			graph.appendClip(timeline, track, clip, media)
		}
	}
	if len(graph.audio) != 0 {
		graph.filters = append(graph.filters, fmt.Sprintf("%samix=inputs=%d:duration=longest:normalize=0,apad[audio]", strings.Join(graph.audio, ""), len(graph.audio)))
	}
	args := append(graph.args, "-filter_complex", strings.Join(graph.filters, ";"), "-map", "["+graph.video+"]", "-c:v", options.Codec,
		"-pix_fmt", "yuv420p", "-r", number(timeline.FPS), "-t", number(timeline.Duration), "-threads", "1", "-map_metadata", "-1", "-map_chapters", "-1")
	if options.CRF != nil {
		args = append(args, "-crf", strconv.Itoa(*options.CRF))
	}
	if options.Codec == "libvpx" || options.Codec == "libvpx-vp9" || options.Codec == "libaom-av1" {
		args = append(args, "-b:v", "0")
	}
	if options.Format == MP4 {
		args = append(args, "-movflags", "+faststart")
	}
	if len(graph.audio) != 0 {
		codec := "aac"
		if options.Format == WebM {
			codec = "libopus"
		}
		args = append(args, "-map", "[audio]", "-c:a", codec, "-ar", "48000", "-ac", "2")
	}
	return args, nil
}

func validateTracks(timeline Timeline) error {
	count := 0
	for _, track := range timeline.Tracks {
		count += len(track.Clips)
		if track.ID == "" || track.Kind != "audio" && track.Kind != "video" || len(track.Clips) > 64 ||
			len(track.Effects) > 16 || !validGain(track.Volume) || count > 128 {
			return ErrTimeline
		}
		for _, effect := range track.Effects {
			if err := validateEffect(effect); err != nil {
				return err
			}
		}
		for _, clip := range track.Clips {
			if clip.ID == "" || clip.Source == "" || !within(clip.Start, 0, timeline.Duration) || !within(clip.Duration, 0.01, timeline.Duration) ||
				!within(clip.Start+clip.Duration, 0.01, timeline.Duration+1e-9) || !within(clip.SourceStart, 0, 86400) || !validGain(clip.Volume) {
				return ErrTimeline
			}
		}
	}
	return nil
}

func (c *compositor) appendClip(timeline Timeline, track Track, clip Clip, media source) {
	input := c.inputs
	c.inputs++
	c.args = append(c.args, "-threads", "1", "-protocol_whitelist", "file", "-f", media.container)
	if media.container == "mov" {
		c.args = append(c.args, "-enable_drefs", "0")
	}
	c.args = append(c.args, "-ss", number(clip.SourceStart), "-i", media.name)
	if track.Kind == "video" {
		width, height := timeline.Resolution.Width, timeline.Resolution.Height
		chain := []string{"trim=duration=" + number(clip.Duration), "setpts=PTS-STARTPTS"}
		for _, effect := range track.Effects {
			if filter := videoFilter(effect, clip); filter != "" {
				chain = append(chain, filter)
			}
		}
		chain = append(chain, fmt.Sprintf("scale=%d:%d:force_original_aspect_ratio=decrease:force_divisible_by=2", width, height),
			fmt.Sprintf("pad=%d:%d:(ow-iw)/2:(oh-ih)/2", width, height), "setsar=1", "setpts=PTS+"+number(clip.Start)+"/TB")
		c.filters = append(c.filters, fmt.Sprintf("[%d:v:0]%s[clipv%d]", input, strings.Join(chain, ","), input))
		next := fmt.Sprintf("merged%d", input)
		c.filters = append(c.filters, fmt.Sprintf("[%s][clipv%d]overlay=eof_action=pass:repeatlast=0:enable='gte(t,%s)*lt(t,%s)'[%s]",
			c.video, input, number(clip.Start), number(clip.Start+clip.Duration), next))
		c.video = next
	}
	if !media.audio || track.Muted || clip.Muted || gain(track.Volume)*gain(clip.Volume) == 0 {
		return
	}
	audio := []string{"atrim=duration=" + number(clip.Duration), "asetpts=PTS-STARTPTS", "aformat=sample_rates=48000:channel_layouts=stereo",
		"volume=" + number(gain(track.Volume)*gain(clip.Volume))}
	for _, effect := range track.Effects {
		if effect.Kind == "volume" {
			start, end := max(0, effect.Start-clip.Start), min(clip.Duration, effect.Start+effect.Duration-clip.Start)
			if end > start {
				audio = append(audio, "volume="+number(effect.Params["level"])+":enable='between(t,"+number(start)+","+number(end)+")'")
			}
		}
	}
	audio = append(audio, fmt.Sprintf("adelay=%d:all=1", int64(math.Round(clip.Start*1000))))
	label := fmt.Sprintf("[clipa%d]", input)
	c.filters = append(c.filters, fmt.Sprintf("[%d:a:0]%s%s", input, strings.Join(audio, ","), label))
	c.audio = append(c.audio, label)
}

func gain(value *float64) float64 {
	if value == nil {
		return 1
	}
	return *value
}

func validGain(value *float64) bool { return within(gain(value), 0, 8) }

func validateEffect(effect Effect) error {
	if !within(effect.Start, 0, 86400) || !within(effect.Duration, 0.01, 86400) || len(effect.Params) > 4 {
		return ErrTimeline
	}
	switch effect.Kind {
	case "fade-in", "fade-out", "crossfade":
	case "crop", "scale":
		w, h := effect.Params["width"], effect.Params["height"]
		if !within(w, 2, 8192) || !within(h, 2, 8192) || math.Trunc(w) != w || math.Trunc(h) != h || !validSize(Resolution{int(w), int(h)}) ||
			!within(effect.Params["x"], 0, 8192) || !within(effect.Params["y"], 0, 8192) {
			return ErrTimeline
		}
	case "volume":
		if value, ok := effect.Params["level"]; !ok || !within(value, 0, 8) {
			return ErrTimeline
		}
	default:
		return ErrTimeline
	}
	return nil
}

func videoFilter(effect Effect, clip Clip) string {
	start := max(0, effect.Start-clip.Start)
	if start >= clip.Duration || effect.Start+effect.Duration <= clip.Start {
		return ""
	}
	switch effect.Kind {
	case "fade-in", "crossfade":
		return "fade=t=in:st=" + number(start) + ":d=" + number(effect.Duration)
	case "fade-out":
		return "fade=t=out:st=" + number(start) + ":d=" + number(effect.Duration)
	case "crop":
		return fmt.Sprintf("crop=%d:%d:%s:%s", int(effect.Params["width"]), int(effect.Params["height"]), number(effect.Params["x"]), number(effect.Params["y"]))
	case "scale":
		return fmt.Sprintf("scale=%d:%d", int(effect.Params["width"]), int(effect.Params["height"]))
	default:
		return ""
	}
}
