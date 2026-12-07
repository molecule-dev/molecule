package textract

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/smithy-go/encoding/cbor"
	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/ocr"
)

func TestTextractSendsSignedDocumentAndUsesOnlyLineBlocks(t *testing.T) {
	fixture := ocrtest.Picture(t)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/service/Textract/operation/DetectDocumentText" ||
			r.Header.Get("Smithy-Protocol") != "rpc-v2-cbor" ||
			!strings.Contains(r.Header.Get("Authorization"), "/us-west-2/textract/aws4_request") {
			t.Error("expected a signed DetectDocumentText operation in the configured region")
		}
		payload, readErr := io.ReadAll(r.Body)
		parsed, decodeErr := cbor.Decode(payload)
		request, _ := parsed.(cbor.Map)
		document, _ := request["Document"].(cbor.Map)
		image, _ := document["Bytes"].(cbor.Slice)
		if readErr != nil || decodeErr != nil || !bytes.Equal(image, fixture.Data) {
			t.Error("Textract document bytes did not reach the API correctly")
		}
		w.Header().Set("Content-Type", "application/cbor")
		w.Header().Set("Smithy-Protocol", "rpc-v2-cbor")
		if calls.Add(1) > 1 {
			w.WriteHeader(403)
			_, _ = w.Write(cbor.Encode(cbor.Map{"__type": cbor.String("AccessDeniedException"), "Message": cbor.String("go-private-provider-body")}))
			return
		}
		_, _ = w.Write(cbor.Encode(cbor.Map{"Blocks": cbor.List{
			cbor.Map{"BlockType": cbor.String("PAGE")},
			cbor.Map{"BlockType": cbor.String("LINE"), "Text": cbor.String("go-one"), "Confidence": cbor.Float32(75)},
			cbor.Map{"BlockType": cbor.String("WORD"), "Text": cbor.String("go-duplicate")},
			cbor.Map{"BlockType": cbor.String("LINE"), "Text": cbor.String("go-two"), "Confidence": cbor.Float32(85)},
		}}))
	}))
	defer server.Close()
	client, err := Open(t.Context(), Config{Region: "us-west-2", Endpoint: server.URL,
		Credentials: credentials.NewStaticCredentialsProvider("go-fixture-access", "go-fixture-secret", "")})
	if err != nil {
		t.Fatal("could not initialize SDK fixture")
	}
	out, err := client.Recognize(t.Context(), fixture, ocr.Options{Language: "ignored"})
	if err != nil || out.Text != "go-one\ngo-two" || len(out.Pages) != 1 || out.Pages[0].Confidence == nil || *out.Pages[0].Confidence != .8 {
		t.Fatal("Textract line ordering or mean confidence changed")
	}
	_, err = client.Recognize(t.Context(), fixture, ocr.Options{})
	var failure *Failure
	if !errors.As(err, &failure) || !errors.Is(err, ocr.ErrFailed) || failure.Status != 403 || strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("Textract refusal did not preserve safe status")
	}
	_, err = client.Recognize(t.Context(), ocr.Input{Data: fixture.Data, MIMEType: "image/gif"}, ocr.Options{})
	if !errors.Is(err, ocr.ErrInput) || calls.Load() != 2 {
		t.Fatal("unsupported MIME type reached the Textract service")
	}
}

func TestTextractLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_OCR") != "1" || os.Getenv("AWS_ACCESS_KEY_ID") == "" || os.Getenv("AWS_SECRET_ACCESS_KEY") == "" {
		t.Skip("requires configured AWS credentials and explicit opt-in")
	}
	region := Region(Config{})
	client, err := Open(t.Context(), Config{Region: region, Endpoint: "https://textract." + region + ".amazonaws.com"})
	if err != nil {
		t.Fatal("could not initialize the live Textract region")
	}
	out, err := client.Recognize(t.Context(), ocrtest.Picture(t), ocr.Options{})
	if err != nil {
		var status *Failure
		if errors.As(err, &status) {
			t.Fatalf("Textract image fixture was refused (HTTP %d)", status.Status)
		}
		t.Fatal("Textract image fixture failed")
	}
	if len(out.Pages) != 1 || out.Pages[0].Confidence == nil || !strings.Contains(strings.Join(strings.Fields(strings.ToUpper(out.Text)), " "), ocrtest.Text) {
		t.Fatal("Textract image did not yield the expected text and confidence")
	}
}
