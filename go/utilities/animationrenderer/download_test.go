package animationrenderer

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

type animationDownload struct {
	Status             int
	ContentType        string
	ContentDisposition string
	Snapshot           JobSnapshot
	FrameCount         int
}

const downloadRequest = `{"doc":{"width":20,"height":20,"fps":4,"duration":0.01,"layers":[]},"options":{"jobId":"go-download","format":"lottie"}}`

func TestAnimationHTTPDownloadsCompletedRenders(t *testing.T) {
	renderer, err := New(nil, nil, 1)
	if err != nil {
		t.Fatal(err)
	}
	queue, err := renderer.Queue(2)
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHTTPHandler(queue, HTTPOptions{Owner: func(r *http.Request) string { return r.Header.Get("X-Fixture-Owner") }})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client := server.Client()
	client.Timeout = 2 * time.Second
	const route = "/animation/render"
	const job = route + "/go-download"
	call := func(method, route, owner, body string, status int) (http.Header, []byte) {
		t.Helper()
		request, err := http.NewRequestWithContext(t.Context(), method, server.URL+route, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("X-Fixture-Owner", owner)
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		data, err := io.ReadAll(response.Body)
		if err != nil || response.StatusCode != status || response.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s returned status %d, expected %d", method, route, response.StatusCode, status)
		}
		return response.Header, data
	}
	_, queued := call("POST", route, "go-owner", downloadRequest, 202)
	var enqueue JobSnapshot
	if json.Unmarshal(queued, &enqueue) != nil || enqueue.TotalFrames != 1 {
		t.Fatal("a positive animation shorter than one frame must render one frame")
	}
	var snapshot JobSnapshot
	for deadline := time.Now().Add(2 * time.Second); snapshot.Status != Complete; time.Sleep(time.Millisecond) {
		_, payload := call("GET", job, "go-owner", "", 200)
		if json.Unmarshal(payload, &snapshot) != nil || snapshot.Status == Failed || time.Now().After(deadline) {
			t.Fatalf("animation did not complete: %+v", snapshot)
		}
	}
	call("GET", job+"?download=1", "go-outsider", "", 404)
	duplicate, _ := call("GET", job+"?download=1&download=1", "go-owner", "", 200)
	if duplicate.Get("Content-Disposition") != "" {
		t.Fatal("a repeated download parameter changed the status response into a download")
	}
	headers, raw := call("GET", job+"?download=1", "go-owner", "", 200)
	var lottie struct {
		FrameCount int `json:"op"`
	}
	if json.Unmarshal(raw, &lottie) != nil || headers.Get("Content-Length") != strconv.Itoa(len(raw)) {
		t.Fatal("the downloaded Lottie document or content length was invalid")
	}
	actual := animationDownload{200, headers.Get("Content-Type"), headers.Get("Content-Disposition"), snapshot, lottie.FrameCount}
	want := animationDownload{200, "application/json", `attachment; filename="go-download.json"`,
		JobSnapshot{ID: "go-download", Status: Complete, Format: Lottie, TotalFrames: 1, FramesRendered: 1, ContentType: "application/json", Extension: "json"}, 1}
	if actual != want {
		t.Fatalf("animation download metadata = %+v, want %+v", actual, want)
	}
	t.Run("published", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_ANIMATION_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the pinned TypeScript animation renderer")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedAnimationDownload, downloadRequest)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var published animationDownload
		if err != nil || json.Unmarshal(output, &published) != nil || actual != published {
			t.Fatalf("Go and the published animation download metadata differ: %v", err)
		}
	})
}

const publishedAnimationDownload = `
import assert from 'node:assert/strict';
import {createAnimationRenderHandler,createAnimationStatusHandler} from '@molecule/api-animation-renderer';
const invoke = async (handler, request) => {
  const result = {headers:{}};
  await handler(request, {
    setStatus(status) { result.status=status; },
    setHeader(name,value) { result.headers[name]=value; },
    sendJson(value) { result.json=value; },
    sendBuffer(value) { result.buffer=value; },
  });
  return result;
};
const enqueued=await invoke(createAnimationRenderHandler(),{body:JSON.parse(process.argv[1])});
assert.equal(enqueued.status,202);
assert.equal(enqueued.json.totalFrames,1);
const params={id:enqueued.json.id};
const get=createAnimationStatusHandler();
let status;
for (let attempts=0; attempts<10; attempts++) {
  status=await invoke(get,{params});
  if (status.json?.status==='complete') break;
  await new Promise(resolve=>setImmediate(resolve));
}
assert.equal(status.json.status,'complete');
const result=await invoke(get,{params,query:{download:'1'}});
assert.equal(result.headers['Content-Length'],String(result.buffer.byteLength));
process.stdout.write(JSON.stringify({
  Status:result.status, ContentType:result.headers['Content-Type'], ContentDisposition:result.headers['Content-Disposition'],
  Snapshot:status.json, FrameCount:JSON.parse(result.buffer).op,
}));
`
