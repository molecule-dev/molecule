package molecule_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/image/molecule"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

func TestHostedImageWireAndRefusals(t *testing.T) {
	var fixture bytes.Buffer
	if err := png.Encode(&fixture, image.NewNRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	encoded := base64.StdEncoding.EncodeToString(fixture.Bytes())
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/image/transform" || r.Header.Get("Authorization") != "Bearer go-image-fixture" {
			t.Error("unexpected hosted image endpoint or authorization")
		}
		var request struct {
			Image string
			Ops   []map[string]any
		}
		if json.NewDecoder(r.Body).Decode(&request) != nil || request.Image != encoded {
			t.Error("hosted pipeline did not preserve the original image bytes")
		}
		w.Header().Set("Content-Type", "application/json")
		switch calls.Add(1) {
		case 1:
			if len(request.Ops) != 2 || request.Ops[0]["op"] != "resize" || request.Ops[0]["width"] != float64(1) || request.Ops[0]["fit"] != "cover" || request.Ops[1]["op"] != "flip" {
				t.Error("hosted pipeline lost its ordered, flattened operations")
			}
		case 2:
			if len(request.Ops) != 1 || request.Ops[0]["op"] != "thumbnail" || request.Ops[0]["size"] != float64(1) {
				t.Error("thumbnail selected an unexpected hosted operation")
			}
		case 3:
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.budgetExceeded","error":"go-private-error-details"}`))
			return
		default:
			_ = json.NewEncoder(w).Encode(molecule.Result{Data: encoded, Format: "jpeg", MIMEType: "image/jpeg", Width: 1, Height: 1, Bytes: fixture.Len()})
			return
		}
		_ = json.NewEncoder(w).Encode(molecule.Result{Data: encoded, Format: "png", MIMEType: "image/png", Width: 1, Height: 1, Bytes: fixture.Len()})
	}))
	defer server.Close()
	ctx := t.Context()
	provider, err := molecule.New(molecule.Config{APIKey: "go-image-fixture", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	steps := []molecule.Operation{molecule.ResizeOp(bondimage.ResizeOptions{Width: 1, Fit: bondimage.Cover}), molecule.FlipOp()}
	if output, err := provider.Transform(ctx, fixture.Bytes(), steps); err != nil || output.Width != 1 || output.Data != encoded || !bytes.Equal(output.Image(), fixture.Bytes()) {
		t.Fatalf("typed pipeline response did not preserve decoded PNG bytes: %v", err)
	}
	if output, err := provider.Thumbnail(ctx, fixture.Bytes(), 1); err != nil || !bytes.Equal(output, fixture.Bytes()) {
		t.Fatalf("hosted thumbnail response = %v", err)
	}
	var failure *molecule.ServiceError
	if _, err := provider.Flop(ctx, fixture.Bytes()); !errors.As(err, &failure) || failure.Status != http.StatusPaymentRequired ||
		failure.Key != "broker.error.budgetExceeded" || !strings.Contains(failure.Hint, "usage billing") ||
		strings.Contains(err.Error(), "go-private-error-details") {
		t.Fatalf("hosted image refusal did not preserve safe details: %v", err)
	}
	if _, err := provider.Convert(ctx, fixture.Bytes(), bondimage.JPEG, 80); !errors.As(err, &failure) || failure.Status != 502 {
		t.Fatalf("mismatched hosted image type error = %v", err)
	}
	if _, err := provider.GetMetadata(ctx, fixture.Bytes()); !errors.As(err, &failure) ||
		failure.Status != http.StatusBadRequest || !strings.Contains(failure.Hint, "Transform") || calls.Load() != 4 {
		t.Fatalf("unsupported metadata operation reached the wrong service: %v", err)
	}
	if _, err := provider.Transform(ctx, make([]byte, molecule.MaxImageBytes+1), steps); !errors.As(err, &failure) || failure.Status != 413 || calls.Load() != 4 {
		t.Fatalf("image size refusal = %v", err)
	}
}

func TestHostedImagePipelinePreservesTypedOperationsAndJPEGReceipt(t *testing.T) {
	var original, transformed bytes.Buffer
	if png.Encode(&original, image.NewNRGBA(image.Rect(0, 0, 4, 4))) != nil ||
		jpeg.Encode(&transformed, image.NewNRGBA(image.Rect(0, 0, 2, 2)), &jpeg.Options{Quality: 75}) != nil {
		t.Fatal("could not create the hosted image pipeline fixtures")
	}
	result := molecule.Result{Data: base64.StdEncoding.EncodeToString(transformed.Bytes()), Format: "jpeg",
		MIMEType: "image/jpeg", Width: 2, Height: 2, Bytes: transformed.Len()}
	want := []map[string]any{
		{"op": "crop", "left": float64(0), "top": float64(1), "width": float64(2), "height": float64(2)},
		{"op": "rotate", "angle": float64(27), "background": "#ffffff"},
		{"op": "optimize", "format": "png", "quality": float64(80), "stripMetadata": false, "progressive": true},
		{"op": "flop"},
		{"op": "thumbnail", "size": float64(2)},
		{"op": "convert", "format": "jpeg", "quality": float64(75)},
	}
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var request struct {
			Image string
			Ops   []map[string]any
		}
		if r.Method != http.MethodPost || r.URL.Path != "/image/transform" ||
			r.Header.Get("Authorization") != "Bearer go-image-op-fixture" || json.NewDecoder(r.Body).Decode(&request) != nil ||
			request.Image != base64.StdEncoding.EncodeToString(original.Bytes()) || !reflect.DeepEqual(request.Ops, want) {
			t.Error("hosted image pipeline changed the order, flattened field names, or explicitly supplied values")
		}
		_ = json.NewEncoder(w).Encode(result)
	}))
	t.Cleanup(upstream.Close)
	provider, err := molecule.New(molecule.Config{APIKey: "go-image-op-fixture", ServicesURL: upstream.URL})
	if err != nil || provider.Name() != "molecule" {
		t.Fatal("could not configure the hosted image pipeline")
	}
	keepMetadata := false
	steps := []molecule.Operation{
		molecule.CropOp(bondimage.CropOptions{Top: 1, Width: 2, Height: 2}),
		molecule.RotateOp(bondimage.RotateOptions{Angle: 27, Background: "#ffffff"}),
		molecule.OptimizeOp(bondimage.OptimizeOptions{Format: bondimage.PNG, Quality: 80, StripMetadata: &keepMetadata, Progressive: true}),
		molecule.FlopOp(), molecule.ThumbnailOp(2), molecule.ConvertOp(bondimage.JPEG, 75),
	}
	ctx := t.Context()
	output, err := provider.Transform(ctx, original.Bytes(), steps)
	if err != nil || output.Format != result.Format || output.Width != result.Width || output.Height != result.Height ||
		output.Bytes != result.Bytes || !bytes.Equal(output.Image(), transformed.Bytes()) {
		t.Fatal("the image transform changed the JPEG receipt or bytes")
	}
	exposed := output.Image()
	exposed[0] = 0
	if !bytes.Equal(output.Image(), transformed.Bytes()) {
		t.Fatal("mutating returned image bytes changed the transform receipt")
	}
	var refused *molecule.ServiceError
	if _, err := provider.Transform(ctx, make([]byte, molecule.MaxImageBytes+1), nil); !errors.As(err, &refused) ||
		refused.Status != http.StatusRequestEntityTooLarge || refused.Key != "hostedServices.error.inputTooLarge" {
		t.Fatal("oversized input did not take precedence over the empty pipeline")
	}
	if _, err := provider.Transform(ctx, original.Bytes(), append(steps, molecule.FlipOp())); !errors.As(err, &refused) ||
		refused.Status != http.StatusRequestEntityTooLarge || calls.Load() != 1 {
		t.Fatal("the provider sent an oversized operation pipeline")
	}
}
