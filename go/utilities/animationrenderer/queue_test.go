package animationrenderer

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRenderQueueCapturesInputAndCancelsWithoutLeakingJobs(t *testing.T) {
	begun := make(chan int, 3)
	release := make(chan struct{}, 1)
	q, err := NewQueue(QueueOptions{MaxJobs: 2, Run: func(ctx context.Context, doc Document, options Options, progress func(int)) (Result, error) {
		progress(1)
		begun <- doc.Width
		select {
		case <-release:
			fill, _ := doc.Layers[0].Shape["fill"].(string)
			return Result{Buffer: []byte(fill), ContentType: "application/json", Extension: "json"}, nil
		case <-ctx.Done():
			return Result{}, ctx.Err()
		}
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	doc := Document{Width: 20, Height: 20, FPS: 3, Duration: 1, Layers: []Layer{{ID: "go-layer", Kind: "rect",
		Shape: map[string]any{"fill": "#123456", "width": 4, "height": 4}}}}
	first, err := q.Submit("go-first", doc, Options{})
	if err != nil {
		t.Fatal(err)
	}
	waitWidth := func(want int) {
		t.Helper()
		select {
		case width := <-begun:
			if width != want {
				t.Fatalf("next render width = %d, want %d", width, want)
			}
		case <-ctx.Done():
			t.Fatal("render queue did not dispatch the next job")
		}
	}
	waitWidth(20)
	if snap := first.Snapshot(); snap.Status != Rendering || snap.FramesRendered != 1 || snap.TotalFrames != 3 {
		t.Fatalf("running snapshot = %+v", snap)
	}
	doc.Width = 21
	second, err := q.Submit("go-second", doc, Options{})
	if err != nil || second.Snapshot().Status != Queued {
		t.Fatal("render ran past the configured concurrency")
	}
	if _, err := q.Submit("go-overflow", doc, Options{}); !errors.Is(err, ErrQueueFull) {
		t.Fatalf("queue overflow = %v", err)
	}
	if !q.Cancel("go-second") || q.Cancel("go-second") {
		t.Fatal("a queued job did not transition exactly once")
	}
	if _, err := second.Wait(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("queued cancellation = %v", err)
	}
	doc.Width = 22
	third, err := q.Submit("go-third", doc, Options{})
	if err != nil {
		t.Fatal(err)
	}
	doc.Layers[0].Shape["fill"] = "#abcdef"
	release <- struct{}{}
	firstResult, err := first.Wait(ctx)
	if err != nil || string(firstResult.Buffer) != "#123456" {
		t.Fatal("the queued job aliased the caller's document")
	}
	firstResult.Buffer[0] = '!'
	again, err := first.Wait(ctx)
	if err != nil || string(again.Buffer) != "#123456" || first.Snapshot().FramesRendered != 3 {
		t.Fatal("a caller modified the stored render result")
	}
	waitWidth(22)
	if !q.Cancel("go-third") {
		t.Fatal("the running renderer could not be cancelled")
	}
	if _, err := third.Wait(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("running cancellation = %v", err)
	}
}

func TestAnimationHTTPScopesJobsAndReturnsPortableSnapshots(t *testing.T) {
	q, err := NewQueue(QueueOptions{Run: func(ctx context.Context, _ Document, _ Options, progress func(int)) (Result, error) {
		progress(1)
		<-ctx.Done()
		return Result{}, ctx.Err()
	}})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHTTPHandler(q, HTTPOptions{Owner: func(r *http.Request) string { return r.Header.Get("x-test-owner") }})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	call := func(method, route, owner, body string, status int) map[string]any {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		request, err := http.NewRequestWithContext(ctx, method, server.URL+route, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("x-test-owner", owner)
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var parsed map[string]any
		if err := json.NewDecoder(response.Body).Decode(&parsed); err != nil || response.StatusCode != status ||
			response.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s returned %d, expected %d (%v)", method, route, response.StatusCode, status, err)
		}
		return parsed
	}
	const route = "/animation/render"
	const id = "go-same-job"
	body := `{"document":{"width":20,"height":20,"fps":4,"duration":1,"layers":[]},"options":{"jobId":"` + id + `","format":"lottie"}}`
	call("POST", route, "", body, 401)
	invalid := call("POST", route, "go-first-owner", strings.Replace(body, "lottie", "unknown", 1), 400)
	if invalid["error"] != "options.format must be one of: lottie, mp4, gif" {
		t.Fatal("invalid format was not reported as a public request error")
	}
	created := call("POST", route, "go-first-owner", body, 202)
	if created["id"] != id || created["status"] != "rendering" || created["totalFrames"] != float64(4) || len(created) != 4 {
		t.Fatalf("enqueue response = %+v", created)
	}
	call("GET", route+"/"+id, "go-second-owner", "", 404)
	call("DELETE", route+"/"+id, "go-second-owner", "", 404)
	own := call("GET", route+"/"+id+"?download=1", "go-first-owner", "", 200)
	if own["id"] != id || own["format"] != "lottie" || own["totalFrames"] != float64(4) {
		t.Fatalf("status response = %+v", own)
	}
	call("POST", route, "go-second-owner", body, 202)
	call("DELETE", route+"/"+id, "go-first-owner", "", 200)
	call("DELETE", route+"/"+id, "go-first-owner", "", 409)
	call("DELETE", route+"/"+id, "go-second-owner", "", 200)
	call("GET", route, "go-first-owner", "", 400)
}

func TestRenderQueueContainsPanicAndKeepsDispatching(t *testing.T) {
	q, err := NewQueue(QueueOptions{Run: func(_ context.Context, doc Document, _ Options, _ func(int)) (Result, error) {
		if doc.Width == 10 {
			panic("private synthetic renderer panic")
		}
		return Result{Buffer: []byte("go-rendered")}, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	first, err := q.Submit("", Document{Width: 10, Height: 10, Duration: 1}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	second, err := q.Submit("", Document{Width: 20, Height: 10, Duration: 1}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, err := first.Wait(ctx); !errors.Is(err, ErrRender) || first.Snapshot().Error != ErrRender.Error() {
		t.Fatal("renderer panic escaped the bounded queue")
	}
	if result, err := second.Wait(ctx); err != nil || string(result.Buffer) != "go-rendered" {
		t.Fatal("a renderer failure prevented later work")
	}
}
