package animationrenderer

import (
	"bytes"
	"context"
	"fmt"
	"image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"
)

// FFmpegEncoder assembles validated PNG frames without invoking a shell.
type FFmpegEncoder struct{ Executable string }

func (encoder FFmpegEncoder) Encode(ctx context.Context, format Format, frames [][]byte, resolution Resolution, fps float64) ([]byte, error) {
	if len(frames) == 0 || len(frames) > 3600 || !(fps >= 1 && fps <= 120) || format != MP4 && format != GIF ||
		resolution.Width < 1 || resolution.Height < 1 || resolution.Width > 4096 || resolution.Height > 4096 ||
		format == MP4 && (resolution.Width%2 != 0 || resolution.Height%2 != 0) {
		return nil, ErrDocument
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	root, err := os.MkdirTemp("", "go-animation-")
	if err != nil {
		return nil, ErrRender
	}
	defer os.RemoveAll(root)
	const byteLimit = 128 << 20
	remaining := byteLimit
	for index, frame := range frames {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		remaining -= len(frame)
		if remaining < 0 {
			return nil, ErrRender
		}
		values, err := png.DecodeConfig(bytes.NewReader(frame))
		if err != nil || values.Width != resolution.Width || values.Height != resolution.Height {
			return nil, ErrDocument
		}
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("%08d.png", index)), frame, 0600); err != nil {
			return nil, ErrRender
		}
	}
	binary := encoder.Executable
	if binary == "" {
		binary = "ffmpeg"
	}
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-n", "-filter_complex_threads", "1", "-protocol_whitelist", "file",
		"-f", "image2", "-framerate", strconv.FormatFloat(fps, 'f', -1, 64), "-start_number", "0", "-c:v", "png", "-i", "%08d.png"}
	if format == MP4 {
		args = append(args, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart")
	} else {
		args = append(args, "-filter_complex", "[0:v]split[a][b];[a]palettegen[p];[b][p]paletteuse", "-loop", "0")
	}
	destination := "go-animation." + string(format)
	args = append(args, "-threads", "1", "-fs", strconv.Itoa(byteLimit), "-f", string(format), destination)
	command := exec.CommandContext(ctx, binary, args...)
	command.Dir = root
	command.Env = []string{"LANG=C", "LC_ALL=C", "PATH=" + os.Getenv("PATH")}
	command.Stdout, command.Stderr = io.Discard, io.Discard
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrRender
	}
	file, err := os.Open(filepath.Join(root, destination))
	if err != nil {
		return nil, ErrRender
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, byteLimit+1))
	if err != nil || len(data) < 12 || len(data) >= byteLimit ||
		format == MP4 && string(data[4:8]) != "ftyp" || format == GIF && string(data[:3]) != "GIF" {
		return nil, ErrRender
	}
	return data, nil
}
