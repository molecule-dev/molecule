package browsercapture

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

func TestChromiumReusesProcessWithoutSharingCaptureState(t *testing.T) {
	executable := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if executable == "" {
		t.Skip("requires local Chromium")
	}
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<!doctype html><title>go browser fixture</title>")
	}))
	defer fixture.Close()
	address, err := url.Parse(fixture.URL)
	if err != nil {
		t.Fatal(err)
	}
	type observed struct {
		pid     int
		storage string
		closed  <-chan struct{}
	}
	for _, exercise := range []struct {
		name  string
		reuse *bool
	}{{"shared", nil}, {"fresh", new(false)}} {
		t.Run(exercise.name, func(t *testing.T) {
			browser, err := New(Config{Executable: executable, DisableSandbox: os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1",
				AllowPrivateNetworks: true, ReuseBrowser: exercise.reuse})
			if err != nil {
				t.Fatal(err)
			}
			defer browser.Close()
			job := Job{URL: address, Width: 64, Height: 48, Scale: 1}
			capture := func(ctx context.Context, script string) (observed, error) {
				return Run(ctx, browser, job, func(ctx context.Context, target *chromedp.Target) (observed, error) {
					instance := chromedp.FromContext(ctx).Browser
					value, err := chromedp.Evaluate[string](script)(ctx, target)
					return observed{pid: instance.Process().Pid, storage: value, closed: instance.LostConnection}, err
				})
			}
			firstCtx, cancel := context.WithCancel(t.Context())
			first, err := capture(firstCtx, `localStorage.setItem('go-capture','saved'); localStorage.getItem('go-capture')`)
			cancel()
			if err != nil || first.storage != "saved" || first.pid == 0 {
				t.Fatalf("could not save the first capture's state: %v", err)
			}
			second, err := capture(t.Context(), `localStorage.getItem('go-capture') ?? ''`)
			if err != nil || second.storage != "" || (first.pid == second.pid) != (exercise.reuse == nil) {
				t.Fatalf("the second capture did not preserve the requested isolation and process policy: %v", err)
			}
			if exercise.reuse == nil {
				select {
				case <-second.closed:
				case <-time.After(idleBrowserTimeout + 3*time.Second):
					t.Fatal("the idle shared process did not shut down")
				}
				third, err := capture(t.Context(), `document.title`)
				if err != nil || third.pid == second.pid || third.storage != "go browser fixture" {
					t.Fatalf("the idle provider did not reopen a clean browser: %v", err)
				}
				if err := browser.Close(); err != nil {
					t.Fatal(err)
				}
				if _, err := capture(t.Context(), `document.title`); !errors.Is(err, ErrRender) {
					t.Fatal("a closed shared provider started another browser")
				}
			}
		})
	}
}
