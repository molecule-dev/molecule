package pdfkit

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/internal/pdfinfo"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/types"
)

const maxDocumentBytes = 32 << 20
const maxMergedBytes = 64 << 20

func (p *Provider) Merge(ctx context.Context, documents [][]byte) ([]byte, error) {
	if len(documents) == 0 {
		return p.FromHTML(ctx, "", nil)
	}
	if len(documents) > 100 {
		return nil, pdf.ErrDocument
	}
	sources := make([]io.ReadSeeker, 0, len(documents))
	total := 0
	for _, document := range documents {
		total += len(document)
		if !validDocument(document) || total > maxMergedBytes {
			return nil, pdf.ErrDocument
		}
		sources = append(sources, bytes.NewReader(document))
	}
	output := &boundedBuffer{}
	if err := api.MergeRaw(ctx, sources, output, false, configuration()); err != nil {
		return nil, editError(ctx, err)
	}
	return output.Bytes(), nil
}

func (*Provider) AddWatermark(ctx context.Context, document []byte, text string, options *pdf.WatermarkOptions) ([]byte, error) {
	if !validDocument(document) {
		return nil, pdf.ErrDocument
	}
	if strings.TrimSpace(text) == "" || len(text) > 800 || strings.ContainsAny(text, "\x00\r\n") {
		return nil, errors.New("pdfkit: watermark must contain one line of text")
	}
	if options == nil {
		options = &pdf.WatermarkOptions{}
	}
	fontSize, rotation, opacity := floatValue(options.FontSize, 48), floatValue(options.Rotation, -45), floatValue(options.Opacity, 0.15)
	color, alpha, err := colorSpec(options.Color)
	if err != nil || !inRange(fontSize, 1, 300) || !inRange(rotation, -360, 360) || !inRange(opacity, 0, 1) {
		return nil, errors.New("pdfkit: invalid watermark options")
	}
	if opacity == 0 || alpha == 0 {
		if _, err := pdfinfo.Read(ctx, document, maxDocumentBytes); err != nil {
			return nil, err
		}
		return bytes.Clone(document), nil
	}
	if rotation > 180 {
		rotation -= 360
	} else if rotation < -180 {
		rotation += 360
	}
	spec := fmt.Sprintf("fontname:Helvetica, points:%d, scalefactor:1 abs, position:c, rotation:%g, opacity:%g, fillcolor:%s",
		int(math.Round(fontSize)), rotation, opacity*alpha, color)
	config := configuration()
	watermark, err := api.TextWatermark(ctx, text, spec, true, false, types.POINTS, config)
	if err != nil {
		return nil, editError(ctx, err)
	}
	output := &boundedBuffer{}
	if err := api.AddWatermarks(ctx, bytes.NewReader(document), output, nil, watermark, config); err != nil {
		return nil, editError(ctx, err)
	}
	return output.Bytes(), nil
}

func (p *Provider) PageCount(ctx context.Context, document []byte) (int, error) {
	metadata, err := p.GetMetadata(ctx, document)
	return metadata.PageCount, err
}

func (*Provider) GetMetadata(ctx context.Context, document []byte) (pdf.Metadata, error) {
	return pdfinfo.Read(ctx, document, maxMergedBytes)
}

func validDocument(document []byte) bool {
	return len(document) <= maxDocumentBytes && bytes.HasPrefix(document, []byte("%PDF-"))
}

func configuration() *model.Configuration {
	config := model.NewStatelessConfiguration()
	config.Offline = true
	config.WriteObjectStream = false
	config.WriteXRefStream = false
	return config
}

func editError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, errOutputLimit) {
		return errOutputLimit
	}
	return pdf.ErrDocument
}

func floatValue(value *float64, fallback float64) float64 {
	if value != nil {
		return *value
	}
	return fallback
}

var hexColor = regexp.MustCompile(`^#[a-fA-F0-9]{6}$`)
var rgbColor = regexp.MustCompile(`^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$`)

func colorSpec(raw string) (color string, alpha float64, err error) {
	if raw == "" {
		return "#000000", 0.15, nil
	}
	if hexColor.MatchString(raw) {
		return raw, 1, nil
	}
	match := rgbColor.FindStringSubmatch(raw)
	if match == nil {
		return "", 0, errors.New("pdfkit: invalid CSS watermark color")
	}
	r, _ := strconv.Atoi(match[1])
	g, _ := strconv.Atoi(match[2])
	b, _ := strconv.Atoi(match[3])
	alpha = 1
	if match[4] != "" {
		alpha, err = strconv.ParseFloat(match[4], 64)
	}
	if err != nil || r > 255 || g > 255 || b > 255 || !inRange(alpha, 0, 1) {
		return "", 0, errors.New("pdfkit: invalid CSS watermark color")
	}
	return fmt.Sprintf("#%02x%02x%02x", r, g, b), alpha, nil
}

var errOutputLimit = errors.New("pdfkit: output exceeds the document size limit")

type boundedBuffer struct{ buffer bytes.Buffer }

func (b *boundedBuffer) Bytes() []byte { return b.buffer.Bytes() }

func (b *boundedBuffer) Write(data []byte) (int, error) {
	if len(data) > maxMergedBytes-b.buffer.Len() {
		return 0, errOutputLimit
	}
	return b.buffer.Write(data)
}
