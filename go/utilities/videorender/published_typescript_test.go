package videorender

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestVideoHTTPResponsesMatchPublishedHandlers(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_VIDEO_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript video renderer")
	}
	jobs, output := videoJobs(t)
	handler, err := Handler(jobs, HTTPOptions{Owner: func(*http.Request) (string, bool) { return "go-video", true }})
	if err != nil {
		t.Fatal(err)
	}
	type result struct {
		Code int
		Body map[string]any
	}
	var expected []result
	for _, request := range []struct{ method, url, body string }{
		{http.MethodPost, "/render/video", "null"},
		{http.MethodPost, "/render/video", "{}"},
		{http.MethodGet, "/render/jobs/go-unknown", ""},
		{http.MethodDelete, "/render/jobs/go-unknown", ""},
	} {
		reply := httptest.NewRecorder()
		handler.ServeHTTP(reply, httptest.NewRequestWithContext(t.Context(), request.method, request.url, strings.NewReader(request.body)))
		var response map[string]any
		if err := json.Unmarshal(reply.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		expected = append(expected, result{Code: reply.Code, Body: response})
	}
	const script = `
import {createCancelRenderHandler,createEnqueueRenderHandler,createGetRenderStatusHandler} from '@molecule/api-video-render';
const [mediaRoot,outputDir]=process.argv.slice(1);
const enqueue=createEnqueueRenderHandler({mediaRoot,outputDir});
const get=createGetRenderStatusHandler();
const cancel=createCancelRenderHandler();
const results=[];
for (const [handle,req] of [
  [enqueue,{body:null}], [enqueue,{body:{}}],
  [get,{params:{id:'go-unknown'}}], [cancel,{params:{id:'go-unknown'}}],
]) {
  const response={};
  await handle(req,{setStatus(code){response.Code=code},sendJson(body){response.Body=body}});
  results.push(response);
}
process.stdout.write(JSON.stringify(results));`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, t.TempDir(), output)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	data, err := command.Output()
	var published []result
	if err != nil || json.Unmarshal(data, &published) != nil || !reflect.DeepEqual(expected, published) {
		t.Fatalf("Go and published video handler responses differ: Go %v, published %v", expected, published)
	}
}

func TestPublishedVideoWorkerRendersWithFFmpeg(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_VIDEO_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript video renderer")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil || !filepath.IsAbs(fixture) {
		t.Fatal("the video reference requires FFmpeg and an absolute fixture path")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	media, outputs := t.TempDir(), t.TempDir()
	const inputName = "go-reference-square.mp4"
	source := filepath.Join(media, inputName)
	if err := exec.CommandContext(ctx, ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=96x64:r=10:d=0.6",
		"-c:v", "libx264", "-threads", "1", source).Run(); err != nil {
		t.Fatal("could not produce the shared synthetic video")
	}
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: outputs})
	if err != nil {
		t.Fatal("could not configure the Go video renderer")
	}
	timeline := Timeline{Duration: 0.6, Resolution: Resolution{96, 64}, FPS: 10,
		Tracks: []Track{{ID: "go-reference-track", Kind: "video", Clips: []Clip{{ID: "go-reference-clip", Source: inputName, Duration: 0.6}}}}}
	for _, format := range []Format{MP4, WebM} {
		t.Run(string(format), func(t *testing.T) {
			resolution := Resolution{64, 48}
			native, err := renderer.Render(ctx, timeline, Options{Format: format, Resolution: &resolution, FPS: 10, OutputPath: "go-native." + string(format)})
			if err != nil {
				t.Fatal("Go could not render the shared clip")
			}
			command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedVideoWorker, ffmpeg, source, outputs, string(format))
			command.Dir = fixture
			command.Env = []string{"PATH=" + os.Getenv("PATH")}
			if err := command.Run(); err != nil {
				t.Fatal("the published video worker did not complete its render and cancellation checks")
			}
			for _, file := range []string{native, filepath.Join(outputs, "go-reference."+string(format))} {
				verifyPublishedVideoMedia(t, ctx, ffmpeg, file)
			}
		})
	}
}

func verifyPublishedVideoMedia(t *testing.T, ctx context.Context, ffmpeg, file string) {
	t.Helper()
	metadata, err := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", file).Output()
	var output struct {
		Streams []struct {
			Width, Height int
			Rate          string `json:"r_frame_rate"`
		}
		Format struct{ Duration string }
	}
	if err != nil || json.Unmarshal(metadata, &output) != nil || len(output.Streams) != 1 ||
		output.Streams[0].Width != 64 || output.Streams[0].Height != 48 || output.Streams[0].Rate != "10/1" {
		t.Fatal("the worker did not honor output resolution and frame rate")
	}
	duration, err := strconv.ParseFloat(output.Format.Duration, 64)
	if err != nil || math.Abs(duration-0.6) > 0.05 {
		t.Fatalf("the duration of %s was %v, want 0.6 seconds", filepath.Base(file), duration)
	}
	pixels, err := exec.CommandContext(ctx, ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1", "-i", file,
		"-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-threads", "1", "pipe:1").Output()
	if err != nil || len(pixels) != 64*48*3 {
		t.Fatal("could not decode the first rendered video frame")
	}
	center := (24*64 + 32) * 3
	if !slices.EqualFunc(pixels[center:center+3], []byte{0, 0, 255}, func(a, b byte) bool {
		return math.Abs(float64(a)-float64(b)) < 12
	}) {
		t.Fatalf("the center pixel of %s was %v, want blue", filepath.Base(file), pixels[center:center+3])
	}
}

const publishedVideoWorker = `
import assert from 'node:assert/strict';
import {access} from 'node:fs/promises';
import {join} from 'node:path';
import {createMemoryJobStore,processRenderJob,setFfmpegBinaryPath} from '@molecule/api-video-render';
const [ffmpeg,source,outputs,format]=process.argv.slice(1);
setFfmpegBinaryPath(ffmpeg);
const jobStore=createMemoryJobStore();
const jobId='go-reference-video';
const outputPath=join(outputs,'go-reference.'+format);
const message={jobId,timeline:{duration:.6,resolution:{width:96,height:64},fps:10,tracks:[{
  id:'go-reference-track',kind:'video',clips:[{id:'go-reference-clip',source,start:0,duration:.6}]
}]},options:{outputPath,format,codec:format==='mp4'?'libx264':'libvpx-vp9',resolution:{width:64,height:48},fps:10}};
await jobStore.set(jobId,{status:'queued'});
const status=await processRenderJob(message,{jobStore});
assert.equal(status.status,'completed');
assert.equal(status.outputUrl,outputPath);
assert.equal(status.progress,1);
assert.deepEqual(await processRenderJob(message,{jobStore}),status);
const cancelledId='go-cancelled-video';
const cancelPath=join(outputs,'go-cancelled.'+format);
await jobStore.set(cancelledId,{status:'cancelled'});
const cancelled=await processRenderJob({...message,jobId:cancelledId,options:{...message.options,outputPath:cancelPath}},{jobStore});
assert.equal(cancelled.status,'cancelled');
await assert.rejects(access(cancelPath));
`
