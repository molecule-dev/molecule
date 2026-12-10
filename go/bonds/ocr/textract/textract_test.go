package textract

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/smithy-go/encoding/cbor"
	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/ocrtest"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type failureCapture chan analytics.Event

func (failureCapture) Identify(context.Context, analytics.User) error { return nil }
func (failureCapture) Page(context.Context, analytics.PageView) error { return nil }
func (fixture failureCapture) Track(ctx context.Context, event analytics.Event) error {
	select {
	case fixture <- event:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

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
	registry := new(bond.Registry)
	captured := make(failureCapture, 1)
	if err := analytics.SetProvider(registry, captured); err != nil {
		t.Fatal("could not register local Textract telemetry")
	}
	client, err := Open(t.Context(), Config{Region: "us-west-2", Endpoint: server.URL, Registry: registry,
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
	select {
	case event := <-captured:
		if event.Name != "bond.failure" || event.Properties["bond"] != "ocr-textract" ||
			event.Properties["operation"] != "recognize" || event.Properties["message"] != failure.Error() {
			t.Fatal("Textract did not report a sanitized failure to the scoped provider")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Textract did not track a refused API call")
	}
	_, err = client.Recognize(t.Context(), ocr.Input{Data: fixture.Data, MIMEType: "image/gif"}, ocr.Options{})
	if !errors.Is(err, ocr.ErrInput) || calls.Load() != 2 {
		t.Fatal("unsupported MIME type reached the Textract service")
	}
	_, err = client.Recognize(t.Context(), ocr.Input{Data: make([]byte, MaxBytes+1), MIMEType: "image/png"}, ocr.Options{})
	if !errors.Is(err, ocr.ErrInput) || calls.Load() != 2 {
		t.Fatal("an oversized image reached the Textract service")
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

func TestTextractAcceptsJPEGAliasAndEmptyResult(t *testing.T) {
	var jpegData bytes.Buffer
	if err := jpeg.Encode(&jpegData, image.NewGray(image.Rect(0, 0, 16, 16)), nil); err != nil {
		t.Fatal("could not write the JPEG fixture")
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/cbor")
		w.Header().Set("Smithy-Protocol", "rpc-v2-cbor")
		_, _ = w.Write(cbor.Encode(cbor.Map{"Blocks": cbor.List{
			cbor.Map{"BlockType": cbor.String("PAGE")},
		}}))
	}))
	defer server.Close()
	provider, err := Open(t.Context(), Config{Region: "us-west-2", Endpoint: server.URL,
		Credentials: credentials.NewStaticCredentialsProvider("go-fixture-access", "go-fixture-secret", "")})
	if err != nil {
		t.Fatal("could not open the local JPEG fixture provider")
	}
	out, err := provider.Recognize(t.Context(), ocr.Input{Data: jpegData.Bytes(), MIMEType: "image/jpg"}, ocr.Options{})
	if err != nil || calls.Load() != 1 || out.Text != "" || len(out.Pages) != 1 || out.Pages[0].PageNumber != 1 ||
		out.Pages[0].Text != "" || out.Pages[0].Confidence != nil {
		t.Fatal("an image/jpg with no lines did not return an empty, unscored page")
	}
}

func TestTextractLateSettingsAndPublishedResult(t *testing.T) {
	fixture := ocrtest.Picture(t)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		authorization := r.Header.Get("Authorization")
		if r.Method != http.MethodPost || !strings.Contains(authorization, "/us-west-2/textract/aws4_request") ||
			!strings.Contains(authorization, "Credential=go-fixture-access/") {
			t.Error("the provider did not resolve late credentials or honor Textract region precedence")
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error("could not read the Textract fixture request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Header.Get("Smithy-Protocol") == "rpc-v2-cbor" {
			if r.URL.Path != "/service/Textract/operation/DetectDocumentText" || !bytes.Contains(data, fixture.Data) {
				t.Error("the signed CBOR operation did not carry the requested document")
			}
			w.Header().Set("Content-Type", "application/cbor")
			w.Header().Set("Smithy-Protocol", "rpc-v2-cbor")
			_, _ = w.Write(cbor.Encode(cbor.Map{"Blocks": cbor.List{
				cbor.Map{"BlockType": cbor.String("LINE"), "Text": cbor.String("go-first"), "Confidence": cbor.Float32(75)},
				cbor.Map{"BlockType": cbor.String("WORD"), "Text": cbor.String("go-unneeded")},
				cbor.Map{"BlockType": cbor.String("LINE"), "Text": cbor.String("go-second")},
				cbor.Map{"BlockType": cbor.String("LINE"), "Text": cbor.String("go-third"), "Confidence": cbor.Float32(85)},
			}}))
			return
		}
		var request struct{ Document struct{ Bytes []byte } }
		if r.Header.Get("X-Amz-Target") != "Textract.DetectDocumentText" ||
			json.Unmarshal(data, &request) != nil || !bytes.Equal(request.Document.Bytes, fixture.Data) {
			t.Error("the signed JSON operation did not carry the requested document")
		}
		w.Header().Set("Content-Type", "application/x-amz-json-1.1")
		_, _ = io.WriteString(w, `{"Blocks":[{"BlockType":"LINE","Text":"go-first","Confidence":75},{"BlockType":"WORD","Text":"go-unneeded"},{"BlockType":"LINE","Text":"go-second"},{"BlockType":"LINE","Text":"go-third","Confidence":85}]}`)
	}))
	defer server.Close()
	for _, key := range []string{"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_TEXTRACT_ENDPOINT", "AWS_TEXTRACT_REGION", "AWS_REGION"} {
		t.Setenv(key, "")
	}
	t.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	if region := Region(Config{}); region != defaultRegion {
		t.Fatal("missing AWS configuration did not select the default Textract region")
	}
	goProvider, err := Open(t.Context(), Config{})
	if err != nil {
		t.Fatal("Textract rejected a provider opened before configuration was resolved")
	}
	t.Setenv("AWS_TEXTRACT_ENDPOINT", "http://example.invalid")
	if _, err := goProvider.Recognize(t.Context(), fixture, ocr.Options{}); !errors.Is(err, ocr.ErrProvider) {
		t.Fatal("a late insecure remote endpoint passed validation")
	}
	t.Setenv("AWS_TEXTRACT_ENDPOINT", server.URL)
	t.Setenv("AWS_ACCESS_KEY_ID", "go-fixture-access")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "go-fixture-secret")
	t.Setenv("AWS_REGION", "us-east-2")
	t.Setenv("AWS_TEXTRACT_REGION", "us-west-2")
	if Region(Config{Region: "us-west-1"}) != "us-west-1" {
		t.Fatal("explicit region was overridden by AWS environment settings")
	}
	got, err := goProvider.Recognize(t.Context(), fixture, ocr.Options{Language: "ignored"})
	if err != nil || calls.Load() != 1 || got.Text != "go-first\ngo-second\ngo-third" ||
		len(got.Pages) != 1 || got.Pages[0].Confidence == nil || *got.Pages[0].Confidence != .8 {
		t.Fatal("the late-configured provider changed reading order or confidence")
	}
	registry := secrets.New(nil)
	if err := registry.Register(SecretDefinitions()...); err != nil || len(registry.Definitions(nil)) != 3 {
		t.Fatal("Textract configuration declarations were unavailable")
	}
	t.Run("published", func(t *testing.T) {
		fixturePath := os.Getenv("MOLECULE_TEST_TEXTRACT_NODE_DIR")
		if fixturePath == "" {
			t.Skip("requires the published Textract fixture")
		}
		if !filepath.IsAbs(fixturePath) {
			t.Fatal("configure the absolute published Textract fixture path")
		}
		const source = `
import {readFileSync} from 'node:fs';
import {createProvider} from '@molecule/api-ocr-textract';
const provider = createProvider();
Object.assign(process.env, {
  AWS_ACCESS_KEY_ID: 'go-fixture-access', AWS_SECRET_ACCESS_KEY: 'go-fixture-secret',
  AWS_REGION: 'us-east-2', AWS_TEXTRACT_REGION: 'us-west-2', AWS_TEXTRACT_ENDPOINT: process.argv[1],
});
const image = new Uint8Array(readFileSync(0));
process.stdout.write(JSON.stringify(await provider.recognize({data:image,mimeType:'image/png'},{language:'ignored'})));
`
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", source, server.URL)
		command.Dir = fixturePath
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "AWS_EC2_METADATA_DISABLED=true"}
		command.Stdin = bytes.NewReader(fixture.Data)
		data, err := command.Output()
		var reference ocr.Result
		if err != nil || json.Unmarshal(data, &reference) != nil || calls.Load() != 2 {
			t.Fatal("the published Textract provider failed its signed recognition contract")
		}
		actual, _ := json.Marshal(got)
		published, _ := json.Marshal(reference)
		if !bytes.Equal(actual, published) {
			t.Fatal("the native and published Textract recognition results differed")
		}
	})
}
