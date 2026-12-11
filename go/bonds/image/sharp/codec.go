package sharp

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/internal/imagewire"
)

const maxInput = 32 << 20
const maxOutput = 64 << 20
const maxDimension = 8192

type Config struct {
	ImageMagickPath string
	FFmpegPath      string
	// AVIFEncoderPath selects libavif's avifenc for AVIF outputs that preserve metadata.
	AVIFEncoderPath string
	Timeout         time.Duration
	// DefaultQuality sets the fallback across formats. Per-format settings take precedence.
	DefaultQuality        int
	DefaultJPEGQuality    int
	DefaultWebPQuality    int
	DefaultAVIFQuality    int
	DefaultPNGCompression *int
	Progressive           bool
	StripMetadata         *bool
	// LimitInputPixels can lower the provider's built-in input pixel ceiling.
	LimitInputPixels int
}

type Provider struct {
	magick         string
	ffmpeg         string
	avifEncoder    string
	timeout        time.Duration
	quality        int
	qualities      map[bondimage.Format]int
	pngCompression int
	progressive    bool
	stripMetadata  bool
	inputPixels    int
}

var (
	_ bondimage.Provider = (*Provider)(nil)
	_ bondimage.Rotator  = (*Provider)(nil)
	_ bondimage.Flipper  = (*Provider)(nil)
	_ bondimage.Flopper  = (*Provider)(nil)
)

var ErrCodec = errors.New("image processor: local codec failed")

func New(config Config) (*Provider, error) {
	if config.ImageMagickPath == "" {
		config.ImageMagickPath = "magick"
	}
	magick, err := exec.LookPath(config.ImageMagickPath)
	if err != nil {
		return nil, errors.New("image processor: ImageMagick 7 is unavailable")
	}
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	if config.Timeout < 0 || config.LimitInputPixels < 0 {
		return nil, bondimage.ErrInput
	}
	quality, avifQuality := config.DefaultQuality, config.DefaultQuality
	if quality == 0 {
		quality, avifQuality = 80, 50
	}
	qualities := map[bondimage.Format]int{bondimage.JPEG: config.DefaultJPEGQuality,
		bondimage.WebP: config.DefaultWebPQuality, bondimage.AVIF: config.DefaultAVIFQuality}
	for format, configured := range qualities {
		if configured == 0 {
			configured = quality
			if format == bondimage.AVIF {
				configured = avifQuality
			}
		}
		if configured < 1 || configured > 100 {
			return nil, bondimage.ErrInput
		}
		qualities[format] = configured
	}
	qualities[bondimage.TIFF] = qualities[bondimage.JPEG]
	compression := 6
	if config.DefaultPNGCompression != nil {
		compression = *config.DefaultPNGCompression
	}
	if quality < 1 || quality > 100 || compression < 0 || compression > 9 {
		return nil, bondimage.ErrInput
	}
	ffmpeg := ""
	if config.FFmpegPath != "" {
		ffmpeg, err = exec.LookPath(config.FFmpegPath)
		if err != nil {
			return nil, errors.New("image processor: configured FFmpeg is unavailable")
		}
	} else {
		ffmpeg, _ = exec.LookPath("ffmpeg")
	}
	avifEncoder, _ := exec.LookPath("avifenc")
	if config.AVIFEncoderPath != "" {
		avifEncoder, err = exec.LookPath(config.AVIFEncoderPath)
		if err != nil {
			return nil, errors.New("image processor: configured AVIF encoder is unavailable")
		}
	}
	return &Provider{magick: magick, ffmpeg: ffmpeg, avifEncoder: avifEncoder, timeout: config.Timeout, quality: quality, qualities: qualities,
		pngCompression: compression, progressive: config.Progressive,
		stripMetadata: config.StripMetadata == nil || *config.StripMetadata, inputPixels: config.LimitInputPixels}, nil
}

func (*Provider) Name() string { return "sharp" }

func (p *Provider) processingMetadata(ctx context.Context, input []byte) (bondimage.Metadata, error) {
	metadata, err := p.GetMetadata(ctx, input)
	if err == nil && p.inputPixels > 0 && metadata.Width*metadata.Height > p.inputPixels {
		return bondimage.Metadata{}, bondimage.ErrInput
	}
	return metadata, err
}

func (p *Provider) GetMetadata(ctx context.Context, input []byte) (bondimage.Metadata, error) {
	format := imagewire.Detect(input)
	if len(input) == 0 || len(input) > maxInput {
		return bondimage.Metadata{}, bondimage.ErrInput
	}
	if format == "" {
		return bondimage.Metadata{}, bondimage.ErrUnsupported
	}
	args := append(limits("identify"), "-ping", "-format", "%w|%h|%[channels]|%x|%U|%[orientation]", source(format))
	output, err := p.run(ctx, p.magick, args, input, 8<<10)
	if err != nil {
		return bondimage.Metadata{}, err
	}
	fields := strings.Split(strings.TrimSpace(string(output)), "|")
	if len(fields) != 6 {
		return bondimage.Metadata{}, ErrCodec
	}
	width, _ := strconv.Atoi(fields[0])
	height, _ := strconv.Atoi(fields[1])
	if !dimension(width, height) {
		return bondimage.Metadata{}, bondimage.ErrInput
	}
	value := bondimage.Metadata{Width: width, Height: height, Format: string(format), Size: len(input)}
	parts := strings.Fields(fields[2])
	if len(parts) > 0 {
		channels := strings.ToLower(parts[0])
		value.HasAlpha = strings.HasSuffix(channels, "a")
		if channels == "gray" || channels == "graya" {
			count := 1
			if value.HasAlpha {
				count++
			}
			value.Channels = &count
		}
	}
	if value.Channels == nil && len(parts) > 1 {
		if channels, err := strconv.ParseFloat(parts[len(parts)-1], 64); err == nil && channels >= 1 && channels <= 8 {
			count := int(channels)
			value.Channels = &count
		}
	}
	if density, err := strconv.ParseFloat(fields[3], 64); err == nil && density > 0 && density <= 100_000 {
		switch fields[4] {
		case "PixelsPerCentimeter":
			density *= 2.54
		case "PixelsPerInch":
		default:
			density = 0
		}
		// Sharp omits the default resolution of one pixel per millimeter.
		if density > 25.4 {
			density = math.Round(density)
			value.Density = &density
		}
	}
	if orientation := exifOrientation[fields[5]]; orientation != 0 {
		value.Orientation = &orientation
	}
	return value, nil
}

var exifOrientation = map[string]int{"TopLeft": 1, "TopRight": 2, "BottomRight": 3, "BottomLeft": 4,
	"LeftTop": 5, "RightTop": 6, "RightBottom": 7, "LeftBottom": 8}

func dimension(width, height int) bool {
	return width > 0 && height > 0 && width <= maxDimension && height <= maxDimension && height <= (16<<20)/width
}

func limits(prefix ...string) []string {
	return append(prefix, "-limit", "memory", "128MiB", "-limit", "map", "128MiB", "-limit", "disk", "128MiB",
		"-limit", "thread", "2", "-limit", "width", "8192", "-limit", "height", "8192")
}

func source(format bondimage.Format) string { return string(format) + ":-[0]" }

func (p *Provider) transform(ctx context.Context, input []byte, metadata bondimage.Metadata, format bondimage.Format, quality int, operations ...string) ([]byte, error) {
	if imagewire.MIME(format) == "" {
		return nil, bondimage.ErrUnsupported
	}
	if quality == 0 {
		quality = p.defaultQuality(format)
	}
	if quality < 1 || quality > 100 {
		return nil, bondimage.ErrInput
	}
	args := append(limits(), source(bondimage.Format(metadata.Format)))
	args = append(args, operations...)
	args = append(args, p.encodingOptions(format, quality)...)
	if format == bondimage.AVIF {
		preserve := !slices.Contains(operations, "-strip")
		if (preserve || p.ffmpeg == "") && p.avifEncoder == "" {
			return nil, bondimage.ErrUnsupported
		}
		still, err := p.run(ctx, p.magick, append(args, "png:-"), input, maxOutput)
		if err != nil {
			return nil, err
		}
		if preserve || p.ffmpeg == "" {
			return p.avifWithProfiles(ctx, still, quality, preserve)
		}
		return p.avif(ctx, still, quality)
	}
	output, err := p.run(ctx, p.magick, append(args, string(format)+":-"), input, maxOutput)
	if err != nil {
		return nil, err
	}
	if imagewire.Detect(output) != format {
		return nil, ErrCodec
	}
	return output, nil
}

func (p *Provider) defaultQuality(format bondimage.Format) int {
	if quality, ok := p.qualities[format]; ok {
		return quality
	}
	return p.quality
}

func (p *Provider) encodingOptions(format bondimage.Format, quality int) []string {
	options := []string{"-quality", strconv.Itoa(quality)}
	switch format {
	case bondimage.PNG:
		options = append(options, "-define", "png:compression-level="+strconv.Itoa(p.pngCompression))
	case bondimage.JPEG:
		options = append(options, "-background", "black", "-alpha", "remove", "-alpha", "off")
	case bondimage.TIFF:
		options = append(options, "-background", "black", "-alpha", "remove", "-alpha", "off", "-compress", "JPEG")
	}
	return options
}

func (p *Provider) avif(ctx context.Context, still []byte, quality int) ([]byte, error) {
	dir, err := os.MkdirTemp("", "go-molecule-avif-*")
	if err != nil {
		return nil, ErrCodec
	}
	defer os.RemoveAll(dir)
	output := filepath.Join(dir, "output.avif")
	crf := (100 - quality) * 63 / 100
	args := []string{"-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file,pipe", "-f", "png_pipe", "-i", "pipe:0"}
	if pngHasAlpha(still) {
		args = append(args, "-filter_complex", "[0:v]format=rgba,split[color][mask];[color]format=yuv444p[primary];[mask]alphaextract,format=gray[alpha]",
			"-map", "[primary]", "-map", "[alpha]")
	}
	args = append(args, "-an", "-frames:v", "1", "-c:v", "libaom-av1", "-still-picture", "1", "-threads", "2", "-cpu-used", "6", "-crf", strconv.Itoa(crf), "-f", "avif", output)
	if _, err := p.run(ctx, p.ffmpeg, args, still, 0); err != nil {
		return nil, err
	}
	return readAVIF(ctx, output)
}

func (p *Provider) avifWithProfiles(ctx context.Context, still []byte, quality int, preserve bool) ([]byte, error) {
	dir, err := os.MkdirTemp("", "go-molecule-avif-*")
	if err != nil {
		return nil, ErrCodec
	}
	defer os.RemoveAll(dir)
	input := filepath.Join(dir, "raster.png")
	output := filepath.Join(dir, "output.avif")
	if err := os.WriteFile(input, still, 0600); err != nil {
		return nil, ErrCodec
	}
	args := []string{"--jobs", "2", "--speed", "6", "--qcolor", strconv.Itoa(quality)}
	if !preserve {
		args = append(args, "--ignore-exif", "--ignore-xmp", "--ignore-icc")
	}
	args = append(args, input, output)
	if _, err := p.run(ctx, p.avifEncoder, args, nil, 32<<10); err != nil {
		return nil, err
	}
	return readAVIF(ctx, output)
}

func readAVIF(ctx context.Context, output string) ([]byte, error) {
	info, err := os.Stat(output)
	if err != nil || info.Size() <= 0 || info.Size() > maxOutput {
		return nil, ErrCodec
	}
	data, err := os.ReadFile(output)
	if err != nil || imagewire.Detect(data) != bondimage.AVIF {
		return nil, ErrCodec
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return data, nil
}

func pngHasAlpha(data []byte) bool {
	if len(data) < 33 || imagewire.Detect(data) != bondimage.PNG {
		return false
	}
	if data[25] == 4 || data[25] == 6 {
		return true
	}
	for position := 8; position+12 <= len(data); {
		size := int(binary.BigEndian.Uint32(data[position : position+4]))
		if size < 0 || size > len(data)-position-12 {
			return false
		}
		switch string(data[position+4 : position+8]) {
		case "tRNS":
			return true
		case "IDAT":
			return false
		}
		position += size + 12
	}
	return false
}

func (p *Provider) run(ctx context.Context, executable string, args []string, input []byte, limit int) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	command := exec.CommandContext(ctx, executable, args...)
	command.Stdin = bytes.NewReader(input)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "SystemRoot=" + os.Getenv("SystemRoot"), "LC_ALL=C"}
	command.WaitDelay = time.Second
	var output boundedBuffer
	output.limit = limit
	command.Stdout = &output
	err := command.Run()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, ErrCodec
	}
	return output.buffer.Bytes(), nil
}

type boundedBuffer struct {
	buffer bytes.Buffer
	limit  int
}

func (buffer *boundedBuffer) Write(data []byte) (int, error) {
	if len(data) > buffer.limit-buffer.buffer.Len() {
		return 0, fmt.Errorf("%w: output exceeds the size limit", ErrCodec)
	}
	return buffer.buffer.Write(data)
}
