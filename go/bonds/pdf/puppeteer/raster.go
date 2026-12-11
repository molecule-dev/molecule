//go:build !js

package puppeteer

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/core/screenshots"
	"github.com/molecule-dev/molecule/go/internal/screenshotwire"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
)

func (p *Provider) ToImages(ctx context.Context, document []byte, options *pdf.RenderOptions) ([][]byte, error) {
	if p.poppler == "" {
		return nil, pdf.ErrUnsupported
	}
	if len(document) > maxPDFBytes || !bytes.HasPrefix(document, []byte("%PDF-")) {
		return nil, pdf.ErrDocument
	}
	if options == nil {
		options = &pdf.RenderOptions{}
	}
	format := screenshots.Format(options.Format)
	if format == "" {
		format = screenshots.PNG
	}
	dpi, quality := options.DPI, options.Quality
	if dpi == 0 {
		dpi = 150
	}
	if quality == 0 {
		quality = 80
	}
	if (format != screenshots.PNG && format != screenshots.JPEG) || dpi < 1 || dpi > 1200 ||
		(format == screenshots.JPEG && (quality < 1 || quality > 100)) {
		return nil, pdf.ErrDocument
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	config := model.NewStatelessConfiguration()
	config.Offline = true
	parsed, err := api.ReadAndValidate(ctx, bytes.NewReader(document), config)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, pdf.ErrDocument
	}
	pages, err := parsed.PageBoundaries(ctx, nil)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, pdf.ErrDocument
	}
	selected := options.Pages
	if selected == nil {
		if len(pages) > 100 {
			return nil, pdf.ErrDocument
		}
		selected = make([]int, len(pages))
		for i := range selected {
			selected[i] = i + 1
		}
	}
	if len(selected) > 100 {
		return nil, pdf.ErrDocument
	}
	var images = make([][]byte, 0, len(selected))
	remainingBytes := 64 << 20
	for _, pageNumber := range selected {
		if pageNumber < 1 || pageNumber > len(pages) {
			continue
		}
		page := pages[pageNumber-1]
		box := page.CropBox()
		if box == nil || box.Width() <= 0 || box.Height() <= 0 {
			return nil, pdf.ErrDocument
		}
		// Match the PDF.js viewport's CSS pixel scale and canvas rounding.
		width := max(1, math.Round(box.Width()*float64(dpi)/96))
		height := max(1, math.Round(box.Height()*float64(dpi)/96))
		if page.Rot%180 != 0 {
			width, height = height, width
		}
		if !(width*height <= screenshotwire.MaxPixels) {
			return nil, pdf.ErrDocument
		}
		raster, err := p.rasterPage(ctx, document, pageNumber, int(width), int(height), quality, format, min(remainingBytes, screenshotwire.MaxBytes))
		if err != nil {
			return nil, err
		}
		images = append(images, raster)
		remainingBytes -= len(raster)
	}
	return images, nil
}

func (p *Provider) rasterPage(ctx context.Context, document []byte, number, width, height, quality int, format screenshots.Format, limit int) ([]byte, error) {
	if limit <= 0 {
		return nil, pdf.ErrDocument
	}
	index := strconv.Itoa(number)
	arguments := []string{"-f", index, "-l", index, "-singlefile", "-cropbox", "-scale-dimension-before-rotation",
		"-scale-to-x", strconv.Itoa(width), "-scale-to-y", strconv.Itoa(height)}
	if format == screenshots.JPEG {
		arguments = append(arguments, "-jpeg", "-jpegopt", "quality="+strconv.Itoa(quality))
	} else {
		arguments = append(arguments, "-png")
	}
	arguments = append(arguments, "-")
	command := exec.CommandContext(ctx, p.poppler, arguments...)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8", "TZ=UTC"}
	command.Stdin = bytes.NewReader(document)
	command.Stderr = io.Discard
	output := &limitedPage{limit: limit}
	command.Stdout = output
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, pdf.ErrDocument
	}
	if w, h, actual, err := screenshotwire.ImageDimensions(output.buffer.Bytes()); err != nil || actual != format || w != width || h != height {
		return nil, pdf.ErrDocument
	}
	return output.buffer.Bytes(), nil
}

type limitedPage struct {
	buffer bytes.Buffer
	limit  int
}

func (p *limitedPage) Write(data []byte) (int, error) {
	if len(data) > p.limit-p.buffer.Len() {
		return 0, errors.New("puppeteer pdf: raster exceeds the size limit")
	}
	return p.buffer.Write(data)
}
