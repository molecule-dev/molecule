package tesseract

import (
	"bytes"
	"compress/gzip"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ocr"
)

func TestTesseractConfiguredTrainedDataLive(t *testing.T) {
	installed := os.Getenv("MOLECULE_TEST_TESSERACT_DATA_DIR")
	if !filepath.IsAbs(installed) {
		t.Skip("requires the local native Tesseract English model")
	}
	trained, err := os.ReadFile(filepath.Join(installed, "eng.traineddata"))
	if err != nil {
		t.Fatal("could not read the installed model fixture")
	}
	var packed bytes.Buffer
	compressed := gzip.NewWriter(&packed)
	_, writeErr := compressed.Write(trained)
	if err := errors.Join(writeErr, compressed.Close()); err != nil {
		t.Fatal("could not prepare a compressed language model")
	}
	image := crossRuntimePage(t)
	recognize := func(t *testing.T, provider *Provider) {
		t.Helper()
		result, err := provider.Recognize(t.Context(), image, ocr.Options{Language: "eng"})
		if err != nil || strings.Join(strings.Fields(result.Text), " ") != "MOLECULE TEST SAFETY CHECK" || len(result.Pages) != 1 || result.Pages[0].Confidence == nil {
			t.Fatalf("Tesseract did not recognize the synthetic document: %q (%v)", result.Text, err)
		}
	}
	t.Run("plainDirectory", func(t *testing.T) {
		compressed := false
		provider, err := New(Config{TrainedData: &TrainedDataConfig{Source: installed, CacheDir: t.TempDir(), Compressed: &compressed}})
		if err != nil {
			t.Fatal("the provider did not accept the plain directory")
		}
		t.Cleanup(func() { _ = provider.Dispose() })
		recognize(t, provider)
	})
	t.Run("compressedFileURL", func(t *testing.T) {
		folder := t.TempDir()
		if err := os.WriteFile(filepath.Join(folder, "eng.traineddata.gz"), packed.Bytes(), 0600); err != nil {
			t.Fatal("could not write the compressed model fixture")
		}
		source := (&url.URL{Scheme: "file", Path: folder}).String()
		provider, err := New(Config{TrainedData: &TrainedDataConfig{Source: source, CacheDir: t.TempDir()}})
		if err != nil {
			t.Fatal("the provider did not accept a compressed local model directory")
		}
		t.Cleanup(func() { _ = provider.Dispose() })
		recognize(t, provider)
	})
	t.Run("mirrorAndCache", func(t *testing.T) {
		var requests atomic.Int32
		mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet || r.URL.Path != "/go-models/eng.traineddata.gz" || r.Header.Get("Authorization") != "" {
				t.Error("the OCR model request escaped its scoped public mirror path")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if requests.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_, _ = w.Write(packed.Bytes())
		}))
		t.Cleanup(mirror.Close)
		config := Config{TrainedData: &TrainedDataConfig{Source: mirror.URL + "/go-models", CacheDir: t.TempDir()}}
		provider, err := New(config)
		if err != nil {
			t.Fatal("the provider rejected an isolated mirror")
		}
		t.Cleanup(func() { _ = provider.Dispose() })
		if _, err := provider.Recognize(t.Context(), image, ocr.Options{}); !errors.Is(err, ocr.ErrProvider) {
			t.Fatal("the provider did not detect an unavailable model")
		}
		recognize(t, provider)
		mirror.Close()
		restarted, err := New(config)
		if err != nil {
			t.Fatal("could not repeat the model configuration")
		}
		t.Cleanup(func() { _ = restarted.Dispose() })
		recognize(t, restarted)
		if requests.Load() != 2 {
			t.Fatal("the provider did not retry a failed model fetch or reuse the cached success")
		}
	})
}
