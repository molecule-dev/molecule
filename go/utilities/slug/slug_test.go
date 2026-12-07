package slug_test

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/slug"
)

func TestSlugContract(t *testing.T) {
	for input, want := range map[string]string{
		"Café au lait": "cafe-au-lait", "Straße Øresund": "strasse-oresund", "  A/B  C!!  ": "a-b-c", "♥☺": "",
		"Æsir Þing łódź": "aesir-thing-lodz",
	} {
		if got := slug.Slugify(input, slug.Options{}); got != want {
			t.Fatalf("slug %q, want %q", got, want)
		}
	}
	if got := slug.Slugify("one two three four", slug.Options{MaxLength: 10, Separator: "_"}); got != "one_two" {
		t.Fatalf("word boundary was not used: %q", got)
	}
	ctx := t.Context()
	value, err := slug.Unique(ctx, "Go Test", func(_ context.Context, key string) (bool, error) {
		return key == "go-test" || key == "go-test-2", nil
	}, slug.UniqueOptions{})
	if err != nil || value != "go-test-3" {
		t.Fatal("numbered collision resolution changed")
	}
	value, err = slug.Unique(ctx, "♥", func(_ context.Context, key string) (bool, error) { return false, nil },
		slug.UniqueOptions{AlwaysSuffix: true, Fallback: "go-fallback"})
	if err != nil || !regexp.MustCompile(`^go-fallback-[a-z0-9]{6}$`).MatchString(value) {
		t.Fatal("random suffix or fallback was not applied")
	}
	calls := 0
	if _, err = slug.Unique(ctx, "go-test", func(context.Context, string) (bool, error) {
		calls++
		return true, nil
	}, slug.UniqueOptions{MaxNumbered: 2}); err == nil || calls != 12 {
		t.Fatal("exhausted candidate search did not return promptly")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = slug.Unique(cancelled, "go-test", func(context.Context, string) (bool, error) {
		t.Fatal("canceled uniqueness check called the store")
		return false, nil
	}, slug.UniqueOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatal("context cancellation was lost")
	}
}

func TestUniqueSlugIncludesSuffixWithinLength(t *testing.T) {
	const maxLength = 255
	base := strings.Repeat("x", maxLength)
	options := slug.UniqueOptions{Options: slug.Options{MaxLength: maxLength}}
	slugged, err := slug.Unique(t.Context(), base, func(_ context.Context, candidate string) (bool, error) {
		if len(candidate) > maxLength {
			t.Fatal("lookup received a candidate larger than the schema column")
		}
		return candidate == base, nil
	}, options)
	if err != nil || slugged != base[:maxLength-2]+"-2" {
		t.Fatal("collision suffix did not fit while preserving the original slug prefix")
	}
	options.AlwaysSuffix = true
	slugged, err = slug.Unique(t.Context(), base, func(context.Context, string) (bool, error) {
		return false, nil
	}, options)
	if err != nil || len(slugged) != maxLength || !regexp.MustCompile(`-[a-z0-9]{6}$`).MatchString(slugged) {
		t.Fatal("random suffix exceeded the configured length")
	}
	options.AlwaysSuffix, options.MaxLength, options.MaxNumbered = false, 4, 1
	slugged, err = slug.Unique(t.Context(), base, func(_ context.Context, candidate string) (bool, error) {
		return candidate == "xxxx", nil
	}, options)
	if err != nil || len(slugged) != options.MaxLength {
		t.Fatal("random fallback did not honor a short maximum length")
	}
}
