// Package browsercapture runs a single isolated Chromium page for a capture.
package browsercapture

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"os/exec"
	"slices"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/fetch"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
	"github.com/molecule-dev/molecule/go/internal/publicnet"
)

var ErrPrivateTarget = errors.New("browser capture: target must resolve to a public address")
var ErrRender = errors.New("browser capture: Chromium failed to render the requested content")

type Config struct {
	Executable           string
	Timeout              time.Duration
	MaxConcurrent        int
	AllowPrivateNetworks bool
	DisableSandbox       bool
	// ReuseBrowser defaults to true. Each capture still gets an isolated browser context.
	ReuseBrowser *bool
}

type Browser struct {
	config Config
	gate   chan struct{}
	cache  *browserCache
}

type Job struct {
	URL                   *url.URL
	HTML                  string
	Width, Height         int
	Scale                 float64
	Delay                 time.Duration
	TransparentBackground bool
}

func New(config Config) (*Browser, error) {
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	if config.MaxConcurrent == 0 {
		config.MaxConcurrent = 2
	}
	if config.Timeout < 0 || config.MaxConcurrent < 1 || config.MaxConcurrent > 32 {
		return nil, errors.New("browser capture: invalid timeout or concurrency limit")
	}
	if config.Executable == "" {
		config.Executable = os.Getenv("MOLECULE_CHROMIUM_EXECUTABLE")
	}
	if config.Executable == "" {
		for _, program := range []string{"chromium", "chromium-browser", "google-chrome", "chrome-headless-shell"} {
			if path, err := exec.LookPath(program); err == nil {
				config.Executable = path
				break
			}
		}
	}
	executable, err := exec.LookPath(config.Executable)
	if err != nil {
		return nil, errors.New("browser capture: a Chromium executable is required")
	}
	config.Executable = executable
	browser := &Browser{config: config, gate: make(chan struct{}, config.MaxConcurrent)}
	if config.ReuseBrowser == nil || *config.ReuseBrowser {
		browser.cache = &browserCache{lock: make(chan struct{}, 1)}
	}
	return browser, nil
}

// Run gives action a live, loaded page and releases its browsing state when it returns.
func Run[T any](ctx context.Context, b *Browser, job Job, action chromedp.Action[T]) (T, error) {
	var empty T
	if b == nil || action == nil || job.Width < 1 || job.Height < 1 || job.Scale < 1 || job.Delay < 0 || (job.URL == nil) == (job.HTML == "") {
		return empty, ErrRender
	}
	ctx, timeout := context.WithTimeout(ctx, b.config.Timeout)
	defer timeout()
	select {
	case b.gate <- struct{}{}:
		defer func() { <-b.gate }()
	case <-ctx.Done():
		return empty, ctx.Err()
	}
	if job.URL != nil && !b.config.AllowPrivateNetworks {
		if err := requirePublic(ctx, job.URL.Hostname()); err != nil {
			return empty, err
		}
	}
	pageCtx, closePage, err := b.openPage(ctx)
	if err != nil {
		return empty, err
	}
	defer closePage()
	if err := guardRequests(pageCtx); err != nil {
		return empty, safeError(ctx)
	}
	if _, err := chromedp.Call(pageCtx, emulation.SetDeviceMetricsOverride, emulation.SetDeviceMetricsOverrideParams{
		Width: int64(job.Width), Height: int64(job.Height), DeviceScaleFactor: job.Scale,
	}); err != nil {
		return empty, safeError(ctx)
	}
	if job.TransparentBackground {
		// The generated color omits zero alpha. Send it explicitly to Chromium.
		background := cdp.Command[map[string]any, cdp.Empty]{Method: emulation.CommandSetDefaultBackgroundColorOverride}
		if _, err := chromedp.Call(pageCtx, background, map[string]any{"color": map[string]int{"r": 0, "g": 0, "b": 0, "a": 0}}); err != nil {
			return empty, safeError(ctx)
		}
	}
	if err := loadPage(pageCtx, job); err != nil {
		return empty, safeError(ctx)
	}
	if job.Delay > 0 {
		if err := chromedp.Do(pageCtx, chromedp.Sleep(job.Delay)); err != nil {
			return empty, safeError(ctx)
		}
	}
	return chromedp.Run(pageCtx, action)
}

func (b *Browser) allocator(ctx context.Context, proxyAddress string) (context.Context, context.CancelFunc) {
	flags := append(slices.Clone(chromedp.DefaultExecAllocatorOptions[:]),
		chromedp.ExecPath(b.config.Executable),
		chromedp.ProxyServer("http://"+proxyAddress),
		chromedp.Flag("proxy-bypass-list", "<-loopback>"),
		chromedp.Flag("disable-quic", true),
		chromedp.Flag("force-webrtc-ip-handling-policy", "disable_non_proxied_udp"),
		chromedp.Flag("no-sandbox", b.config.DisableSandbox),
		chromedp.Flag("disable-setuid-sandbox", b.config.DisableSandbox),
		chromedp.ModifyCmdFunc(func(command *exec.Cmd) {
			command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8", "TZ=UTC"}
		}),
	)
	return chromedp.NewExecAllocator(ctx, flags...)
}

func safeError(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return ErrRender
}

func requirePublic(ctx context.Context, hostname string) error {
	if !publicnet.AcceptableHost(hostname) {
		return ErrPrivateTarget
	}
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", hostname)
	if err != nil || len(addresses) == 0 {
		return ErrPrivateTarget
	}
	for _, address := range addresses {
		if !publicnet.PublicIP(address) {
			return ErrPrivateTarget
		}
	}
	return nil
}

func guardRequests(ctx context.Context) error {
	events := chromedp.Events(ctx, fetch.RequestPaused)
	go func() {
		for event, err := range events {
			if err != nil {
				return
			}
			allowed := false
			if event.Request != nil {
				if target, err := url.Parse(event.Request.URL); err == nil {
					switch target.Scheme {
					case "http", "https", "data", "blob", "about":
						allowed = target.User == nil
					}
				}
			}
			if allowed {
				_, _ = chromedp.Call(ctx, fetch.ContinueRequest, fetch.ContinueRequestParams{RequestID: event.RequestID})
			} else {
				_, _ = chromedp.Call(ctx, fetch.FailRequest, fetch.FailRequestParams{RequestID: event.RequestID, ErrorReason: network.ErrorReasonBlockedByClient})
			}
		}
	}()
	_, err := chromedp.Call(ctx, fetch.Enable, fetch.EnableParams{})
	return err
}

func loadPage(ctx context.Context, job Job) error {
	if job.URL != nil {
		return chromedp.Do(ctx, chromedp.Navigate(job.URL.String()))
	}
	frames, err := chromedp.Call(ctx, page.GetFrameTree, cdp.Empty{})
	if err != nil || frames.FrameTree == nil || frames.FrameTree.Frame == nil {
		return ErrRender
	}
	events := chromedp.Events(ctx, page.LoadEventFired)
	if _, err := chromedp.Call(ctx, page.SetDocumentContent, page.SetDocumentContentParams{FrameID: frames.FrameTree.Frame.ID, HTML: job.HTML}); err != nil {
		return err
	}
	for _, err := range events {
		return err
	}
	return ErrRender
}
