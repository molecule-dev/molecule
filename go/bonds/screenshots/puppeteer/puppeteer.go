//go:build !js

// Package puppeteer implements the Chromium screenshot contract directly through DevTools.
package puppeteer

import (
	"context"
	"math"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
	"github.com/molecule-dev/molecule/go/core/screenshots"
	"github.com/molecule-dev/molecule/go/internal/browsercapture"
	"github.com/molecule-dev/molecule/go/internal/screenshotwire"
)

type Config = browsercapture.Config

var ErrPrivateTarget = browsercapture.ErrPrivateTarget

type Provider struct{ browser *browsercapture.Browser }

var _ screenshots.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	browser, err := browsercapture.New(config)
	if err != nil {
		return nil, err
	}
	return &Provider{browser: browser}, nil
}

func (*Provider) Name() string { return "puppeteer" }

// Close releases the provider's shared Chromium process.
func (p *Provider) Close() error { return p.browser.Close() }

func ImageDimensions(data []byte) (width, height int, ok bool) {
	width, height, _, err := screenshotwire.ImageDimensions(data)
	return width, height, err == nil
}

func (p *Provider) Capture(ctx context.Context, source screenshots.Source, options *screenshots.Options) ([]byte, error) {
	plan, err := screenshotwire.Prepare(source, options, false)
	if err != nil {
		return nil, err
	}
	job := browsercapture.Job{
		URL: plan.URL, HTML: source.HTML, Width: plan.Width, Height: plan.Height, Scale: plan.Scale,
		Delay: time.Duration(plan.DelayMS) * time.Millisecond, TransparentBackground: plan.TransparentBackground,
	}
	return browsercapture.Run(ctx, p.browser, job, func(ctx context.Context, target *chromedp.Target) ([]byte, error) {
		params := page.CaptureScreenshotParams{Format: page.CaptureScreenshotFormatPng}
		if plan.Format == screenshots.JPEG {
			quality := int64(plan.Quality)
			params.Format, params.Quality = page.CaptureScreenshotFormatJpeg, &quality
		}
		if plan.FullPage {
			claimed, err := chromedp.Run(ctx, chromedp.Evaluate[*float64](`(() => {
				const height = document.documentElement?.scrollHeight;
				return Number.isFinite(height) ? height : null;
			})()`))
			if err != nil {
				return nil, browsercapture.ErrRender
			}
			height := plan.Height
			if claimed != nil && !math.IsNaN(*claimed) && !math.IsInf(*claimed, 0) {
				height = int(min(max(*claimed, 1), screenshotwire.MaxFullPage))
			}
			if !screenshotwire.WithinBudget(plan.Width, height, plan.Scale) {
				return nil, screenshotwire.ErrLarge
			}
			beyond := true
			params.Clip = &page.Viewport{Width: float64(plan.Width), Height: float64(height), Scale: 1}
			params.CaptureBeyondViewport = &beyond
		}
		output, err := cdp.Call(ctx, target, page.CaptureScreenshot, params)
		if err != nil {
			return nil, browsercapture.ErrRender
		}
		if _, _, actual, err := screenshotwire.ImageDimensions(output.Data); err != nil || actual != plan.Format {
			return nil, browsercapture.ErrRender
		}
		return output.Data, nil
	})
}
