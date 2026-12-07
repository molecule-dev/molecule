package tesseract

import (
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/ocr"
)

func TestTesseractTSVPreservesReadingOrderAndConfidence(t *testing.T) {
	header := "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
	content := header +
		"5\t1\t1\t1\t1\t1\t1\t1\t1\t1\t90\tgo-first\n" +
		"5\t1\t1\t1\t1\t2\t1\t1\t1\t1\t70\tgo-second\n" +
		"4\t1\t1\t1\t2\t0\t1\t1\t1\t1\t-1\t\n" +
		"5\t1\t1\t1\t2\t1\t1\t1\t1\t1\t80\tgo-third\n"
	out, err := fromTSV([]byte(content))
	if err != nil || len(out.Pages) != 1 || out.Pages[0].PageNumber != 1 || out.Text != "go-first go-second\ngo-third" ||
		out.Pages[0].Confidence == nil || *out.Pages[0].Confidence != .8 {
		t.Fatal("native result lost line breaks, page number or known confidence values")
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
