package tesseract

import (
	"bytes"
	"context"
	"errors"
	"image"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/ocr"
	"golang.org/x/image/bmp"
	"golang.org/x/image/tiff"
)

func TestTesseractTSVPreservesReadingOrderAndConfidence(t *testing.T) {
	header := "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
	content := header +
		"5\t1\t1\t1\t1\t1\t1\t1\t1\t1\t90\tgo-first\n" +
		"5\t1\t1\t1\t1\t2\t1\t1\t1\t1\t70\tgo-second\n" +
		"4\t1\t1\t1\t2\t0\t1\t1\t1\t1\t-1\t\n" +
		"5\t1\t1\t1\t2\t1\t1\t1\t1\t1\t80\tgo-third\n" +
		"5\t2\t1\t1\t1\t1\t1\t1\t1\t1\t40\tgo-next-page\n"
	out, err := fromTSV([]byte(content))
	if err != nil || len(out.Pages) != 1 || out.Pages[0].PageNumber != 1 || out.Text != "go-first go-second\ngo-third" ||
		out.Pages[0].Confidence == nil || *out.Pages[0].Confidence != .8 {
		t.Fatal("native result lost line breaks, page number or known confidence values")
	}
}

func TestNativeTesseractRasterFormatsLive(t *testing.T) {
	client, err := New(Config{})
	if errors.Is(err, ocr.ErrProvider) {
		t.Skip("local Tesseract executable is unavailable")
	}
	if err != nil {
		t.Fatal(err)
	}
	fixture := ocrtest.Picture(t)
	t.Run("bmp", func(t *testing.T) {
		picture, _, err := image.Decode(bytes.NewReader(fixture.Data))
		if err != nil {
			t.Fatal(err)
		}
		var wire bytes.Buffer
		if err := bmp.Encode(&wire, picture); err != nil {
			t.Fatal(err)
		}
		verifyTranscription(t, client, wire.Bytes(), "image/bmp")
	})
	t.Run("tiff", func(t *testing.T) {
		picture, _, err := image.Decode(bytes.NewReader(fixture.Data))
		if err != nil {
			t.Fatal(err)
		}
		var wire bytes.Buffer
		if err := tiff.Encode(&wire, picture, &tiff.Options{Compression: tiff.Deflate}); err != nil {
			t.Fatal(err)
		}
		verifyTranscription(t, client, wire.Bytes(), "image/tiff")
	})
	t.Run("webp", func(t *testing.T) {
		path, err := exec.LookPath("ffmpeg")
		if err != nil {
			t.Skip("ffmpeg is required to encode the synthetic WebP fixture")
		}
		cmd := exec.CommandContext(t.Context(), path, "-v", "error", "-i", "pipe:0", "-c:v", "libwebp", "-lossless", "1", "-threads", "1", "-f", "webp", "pipe:1")
		cmd.Stdin = bytes.NewReader(fixture.Data)
		wire, err := cmd.Output()
		if err != nil {
			t.Fatal("could not encode the synthetic WebP fixture")
		}
		verifyTranscription(t, client, wire, "image/webp")
	})
}

func verifyTranscription(t *testing.T, client *Provider, data []byte, mime string) {
	t.Helper()
	result, err := client.Recognize(t.Context(), ocr.Input{Data: data, MIMEType: mime}, ocr.Options{})
	text := strings.Join(strings.Fields(strings.ToUpper(result.Text)), " ")
	if err != nil || !strings.Contains(text, ocrtest.Text) || len(result.Pages) != 1 {
		t.Fatalf("native %s fixture was not transcribed: %v", mime, err)
	}
	if _, err := client.Recognize(t.Context(), ocr.Input{Data: data, MIMEType: "image/png"}, ocr.Options{}); !errors.Is(err, ocr.ErrInput) {
		t.Fatal("image bytes accepted under a mismatched MIME type")
	}
}

func TestTesseractDisposeCancelsAndRestartsRecognition(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("the controlled recognizer fixture requires /bin/sh")
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "go-tesseract")
	const fixture = `#!/bin/sh
directory=${0%/*}
if [ -f "$directory/go-release" ]; then
    printf '5\t1\t1\t1\t1\t1\t1\t1\t1\t1\t100\tgo-restart\n'
    exit 0
fi
: > "$directory/go-started"
exec /bin/sleep 30
`
	if err := os.WriteFile(binary, []byte(fixture), 0700); err != nil {
		t.Fatal(err)
	}
	client, err := New(Config{Binary: binary, Timeout: 5 * time.Second, Concurrency: 1})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	picture := ocrtest.Picture(t)
	failure := make(chan error, 1)
	go func() {
		_, err := client.Recognize(ctx, picture, ocr.Options{})
		failure <- err
	}()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		if _, err := os.Stat(filepath.Join(dir, "go-started")); err == nil {
			break
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("controlled recognition did not start")
		}
	}
	if err := client.Dispose(); err != nil {
		t.Fatal(err)
	}
	if err := <-failure; !errors.Is(err, context.Canceled) {
		t.Fatalf("disposed recognition returned %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go-release"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	result, err := client.Recognize(t.Context(), picture, ocr.Options{})
	if err != nil || result.Text != "go-restart" {
		t.Fatalf("disposed provider did not start new work: %v", err)
	}
}

func TestNativeTesseractLive(t *testing.T) {
	client, err := New(Config{})
	if errors.Is(err, ocr.ErrProvider) {
		t.Skip("local Tesseract executable is unavailable")
	}
	if err != nil {
		t.Fatal("could not initialize local Tesseract")
	}
	fixture := ocrtest.Picture(t)
	out, err := client.Recognize(t.Context(), fixture, ocr.Options{Language: "eng"})
	text := strings.Join(strings.Fields(strings.ToUpper(out.Text)), " ")
	if err != nil || len(out.Pages) != 1 || !strings.Contains(text, ocrtest.Text) ||
		out.Pages[0].Confidence == nil || *out.Pages[0].Confidence <= 0 {
		t.Fatal("native Tesseract did not transcribe the synthetic document with confidence")
	}
	if _, err := client.Recognize(t.Context(), fixture, ocr.Options{Language: "../eng"}); !errors.Is(err, ocr.ErrInput) {
		t.Fatal("invalid language was passed to Tesseract")
	}
	if err := client.Dispose(); err != nil {
		t.Fatal("native provider disposal failed")
	}
}
