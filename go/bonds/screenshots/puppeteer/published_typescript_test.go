//go:build !js

package puppeteer_test

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/screenshots/puppeteer"
	"github.com/molecule-dev/molecule/go/core/screenshots"
)

func TestChromiumScreenshotsMatchPublishedProvider(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_PUPPETEER_SCREENSHOT_NODE_DIR")
	executable := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if fixture == "" || executable == "" {
		t.Skip("requires the published TypeScript Puppeteer screenshots provider and Chromium")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	const letterhead = `<!doctype html><style>html,body{margin:0}main{height:260px;background:#3059b8}</style><main></main>`
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/go-letterhead" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(letterhead))
	}))
	defer site.Close()
	noSandbox := os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1"
	provider, err := puppeteer.New(puppeteer.Config{Executable: executable, DisableSandbox: noSandbox, AllowPrivateNetworks: true})
	if err != nil {
		t.Fatal(err)
	}
	type capture struct {
		Name    string               `json:"name"`
		Source  screenshots.Source   `json:"source"`
		Options *screenshots.Options `json:"options"`
	}
	cases := []capture{
		{Name: "default", Source: screenshots.Source{HTML: letterhead}},
		{Name: "full-page", Source: screenshots.Source{URL: "  " + site.URL + "/go-letterhead\n"}, Options: &screenshots.Options{
			Width: 81, Height: 59, FullPage: true, Scale: 1.5, Format: screenshots.JPEG, Quality: 86,
		}},
		{Name: "delayed", Source: screenshots.Source{HTML: `<!doctype html><style>html{background:#3059b8}</style>
<script>setTimeout(()=>{document.documentElement.style.background='#2baa55'},100)</script>`}, Options: &screenshots.Options{
			Width: 81, Height: 59, Scale: 1.5, DelayMS: 250,
		}},
	}
	directory := t.TempDir()
	encoded, err := json.Marshal(cases)
	if err != nil || os.WriteFile(filepath.Join(directory, "cases.json"), encoded, 0600) != nil {
		t.Fatal("could not save Chromium screenshot parity fixtures")
	}
	const reference = `
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createProvider,imageDimensions} from '@molecule/api-screenshots-puppeteer';
const [directory,executablePath,disableSandbox,site] = process.argv.slice(1);
const options = {executablePath, reuseBrowser:false,
  launchArgs:disableSandbox==='true'?['--no-sandbox','--disable-setuid-sandbox']:[]};
await assert.rejects(createProvider(options).capture({url:site+'/go-letterhead'}),/private|public/i);
const provider = createProvider({...options,allowPrivateNetworks:true});
const cases = JSON.parse(await readFile(join(directory,'cases.json'),'utf8'));
for(const {name,source,options} of cases) {
  const image = await provider.capture(source,options ?? undefined);
  assert.ok(imageDimensions(image));
  await writeFile(join(directory,name),image,{mode:0o600});
}
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference,
		directory, executable, strconv.FormatBool(noSandbox), site.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TMPDIR=" + directory}
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("published Puppeteer screenshot fixture failed: %v\n%s", err, output)
	}
	for _, item := range cases {
		t.Run(item.Name, func(t *testing.T) {
			native, err := provider.Capture(ctx, item.Source, item.Options)
			if err != nil {
				t.Fatal(err)
			}
			published, err := os.ReadFile(filepath.Join(directory, item.Name))
			if err != nil {
				t.Fatal("could not read published screenshot")
			}
			actual, format, err := image.Decode(bytes.NewReader(native))
			if err != nil {
				t.Fatal("could not decode Go Chromium screenshot")
			}
			expected, expectedFormat, err := image.Decode(bytes.NewReader(published))
			if err != nil {
				t.Fatal("could not decode published Chromium screenshot")
			}
			if format != expectedFormat || actual.Bounds() != expected.Bounds() {
				t.Fatalf("Go capture %s %v, published capture %s %v", format, actual.Bounds(), expectedFormat, expected.Bounds())
			}
			point := actual.Bounds().Max.Div(2)
			r, g, b, _ := actual.At(point.X, point.Y).RGBA()
			wantR, wantG, wantB, _ := expected.At(point.X, point.Y).RGBA()
			if r != wantR || g != wantG || b != wantB || (g > b) != (item.Name == "delayed") {
				t.Fatal("Go and published Chromium captured different CSS or timer states")
			}
		})
	}
}
