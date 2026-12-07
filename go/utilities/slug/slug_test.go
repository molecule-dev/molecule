package slug_test

import (
	"context"
	"errors"
	"regexp"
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
