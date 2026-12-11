package image_test

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type imageFixture struct{ marker byte }

func (p imageFixture) Resize(_ context.Context, _ []byte, options image.ResizeOptions) ([]byte, error) {
	return []byte{p.marker, byte(options.Width)}, nil
}

func (p imageFixture) Crop(_ context.Context, _ []byte, options image.CropOptions) ([]byte, error) {
	return []byte{p.marker, byte(options.Left)}, nil
}

func (p imageFixture) Convert(_ context.Context, _ []byte, _ image.Format, quality int) ([]byte, error) {
	return []byte{p.marker, byte(quality)}, nil
}

func (p imageFixture) Thumbnail(_ context.Context, _ []byte, size int) ([]byte, error) {
	return []byte{p.marker, byte(size)}, nil
}

func (p imageFixture) Optimize(_ context.Context, _ []byte, options image.OptimizeOptions) ([]byte, error) {
	return []byte{p.marker, byte(options.Quality)}, nil
}

func (p imageFixture) GetMetadata(_ context.Context, input []byte) (image.Metadata, error) {
	return image.Metadata{Width: int(p.marker), Size: len(input)}, nil
}

type fullImageFixture struct{ imageFixture }

func (p fullImageFixture) Rotate(_ context.Context, _ []byte, options image.RotateOptions) ([]byte, error) {
	return []byte{p.marker, byte(options.Angle)}, nil
}

func (p fullImageFixture) Flip(_ context.Context, _ []byte) ([]byte, error) {
	return []byte{p.marker, 7}, nil
}

func (p fullImageFixture) Flop(_ context.Context, _ []byte) ([]byte, error) {
	return []byte{p.marker, 8}, nil
}

func TestRegistryAndImageDispatch(t *testing.T) {
	registry := new(bond.Registry)
	ctx, input := t.Context(), []byte{1, 2, 3}
	if image.HasProvider(registry) || image.HasProvider(nil) {
		t.Fatal("empty registry reports an image provider")
	}
	if _, err := image.GetMetadata(ctx, registry, input); !errors.Is(err, image.ErrUnbonded) {
		t.Fatalf("unbonded metadata = %v", err)
	}
	if err := image.SetProvider(registry, imageFixture{marker: 20}); err != nil {
		t.Fatal(err)
	}
	if !image.HasProvider(registry) {
		t.Fatal("registered image provider is missing")
	}
	if _, err := image.Rotate(ctx, registry, input, image.RotateOptions{}); !errors.Is(err, image.ErrUnsupported) {
		t.Fatalf("unsupported rotate = %v", err)
	}
	if _, err := image.Flip(ctx, registry, input); !errors.Is(err, image.ErrUnsupported) {
		t.Fatalf("unsupported flip = %v", err)
	}
	if _, err := image.Flop(ctx, registry, input); !errors.Is(err, image.ErrUnsupported) {
		t.Fatalf("unsupported flop = %v", err)
	}
	if err := image.SetProvider(registry, fullImageFixture{imageFixture{marker: 21}}); err != nil {
		t.Fatal(err)
	}
	checks := []struct {
		name string
		run  func() ([]byte, error)
	}{
		{"resize", func() ([]byte, error) { return image.Resize(ctx, registry, input, image.ResizeOptions{Width: 1}) }},
		{"crop", func() ([]byte, error) { return image.Crop(ctx, registry, input, image.CropOptions{Left: 2}) }},
		{"convert", func() ([]byte, error) { return image.Convert(ctx, registry, input, image.PNG, 3) }},
		{"thumbnail", func() ([]byte, error) { return image.Thumbnail(ctx, registry, input, 4) }},
		{"optimize", func() ([]byte, error) { return image.Optimize(ctx, registry, input, image.OptimizeOptions{Quality: 5}) }},
		{"rotate", func() ([]byte, error) { return image.Rotate(ctx, registry, input, image.RotateOptions{Angle: 6}) }},
		{"flip", func() ([]byte, error) { return image.Flip(ctx, registry, input) }},
		{"flop", func() ([]byte, error) { return image.Flop(ctx, registry, input) }},
	}
	for i, check := range checks {
		t.Run(check.name, func(t *testing.T) {
			got, err := check.run()
			if err != nil || len(got) != 2 || got[0] != 21 || got[1] != byte(i+1) {
				t.Fatalf("dispatch returned %v, %v", got, err)
			}
		})
	}
	metadata, err := image.GetMetadata(ctx, registry, input)
	if err != nil || metadata.Width != 21 || metadata.Size != len(input) {
		t.Fatalf("metadata dispatch returned %+v, %v", metadata, err)
	}
}
