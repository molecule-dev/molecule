package screenshotwire

import (
	"bytes"
	"errors"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"net/url"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/screenshots"
)

const (
	MinViewport  = 16
	MaxViewport  = 3840
	MaxFullPage  = 20000
	MaxPixels    = 25_000_000
	MaxBytes     = 12 << 20
	maxHTMLUnits = 2_000_000
	maxURLUnits  = 2048
)

var (
	ErrInvalid = errors.New("screenshot: invalid source or capture options")
	ErrLarge   = errors.New("screenshot: input exceeds size limits")
)

type Plan struct {
	URL *url.URL
	screenshots.Options
}

func Prepare(source screenshots.Source, options *screenshots.Options, hosted bool) (Plan, error) {
	var plan Plan
	if (source.URL == "") == (source.HTML == "") {
		return plan, ErrInvalid
	}
	if source.URL != "" {
		rawURL := strings.TrimSpace(source.URL)
		if !withinUTF16(rawURL, maxURLUnits) {
			return plan, ErrInvalid
		}
		address, err := url.Parse(rawURL)
		if err != nil || address.User != nil || address.Hostname() == "" || address.Opaque != "" || (address.Scheme != "http" && address.Scheme != "https") {
			return plan, ErrInvalid
		}
		plan.URL = address
	}
	if !withinUTF16(source.HTML, maxHTMLUnits) {
		return plan, ErrLarge
	}
	if options != nil {
		plan.Options = *options
	}
	if plan.Width == 0 {
		plan.Width = 1280
	}
	if plan.Height == 0 {
		plan.Height = 800
	}
	if plan.Format == "" {
		plan.Format = screenshots.PNG
	}
	if plan.Quality == 0 {
		plan.Quality = 80
	}
	if plan.Scale == 0 {
		plan.Scale = 1
	}
	if plan.Width < MinViewport || plan.Width > MaxViewport || plan.Height < MinViewport || plan.Height > MaxViewport ||
		(plan.Format != screenshots.PNG && plan.Format != screenshots.JPEG) || plan.Quality < 1 || plan.Quality > 100 ||
		plan.TransparentBackground && (hosted || plan.Format != screenshots.PNG) ||
		math.IsNaN(plan.Scale) || plan.Scale < 1 || plan.Scale > 3 || plan.DelayMS < 0 || plan.DelayMS > 5000 {
		return Plan{}, ErrInvalid
	}
	height := plan.Height
	if plan.FullPage {
		if !hosted {
			return plan, nil
		}
		height = MaxFullPage
	}
	if !WithinBudget(plan.Width, height, plan.Scale) {
		return Plan{}, ErrInvalid
	}
	return plan, nil
}

func withinUTF16(input string, limit int) bool {
	if len(input) > limit*3 {
		return false
	}
	for _, runeValue := range input {
		limit -= utf16.RuneLen(runeValue)
		if limit < 0 {
			return false
		}
	}
	return true
}

func WithinBudget(width, height int, scale float64) bool {
	return width > 0 && height > 0 && math.Ceil(float64(width)*scale)*math.Ceil(float64(height)*scale) <= MaxPixels
}

func ImageDimensions(data []byte) (width, height int, format screenshots.Format, err error) {
	if len(data) == 0 || len(data) > MaxBytes {
		return 0, 0, "", ErrInvalid
	}
	config, name, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || !WithinBudget(config.Width, config.Height, 1) || (name != string(screenshots.PNG) && name != string(screenshots.JPEG)) {
		return 0, 0, "", ErrInvalid
	}
	return config.Width, config.Height, screenshots.Format(name), nil
}
