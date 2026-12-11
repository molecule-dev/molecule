package aisummary

import (
	"context"
	"errors"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixtureSummarizer string

func (provider fixtureSummarizer) Name() string { return string(provider) }
func (provider fixtureSummarizer) Summarize(context.Context, Input) (Result, error) {
	return Result{Summary: string(provider)}, nil
}

func TestSummarizationProviderRegistry(t *testing.T) {
	var isolated, another bond.Registry
	first, second := fixtureSummarizer("go-first"), fixtureSummarizer("go-second")
	if _, err := RequireProvider(&isolated); !errors.Is(err, ErrNoProvider) {
		t.Fatal("an empty summarization registry failed without a useful error")
	}
	if err := bond.RegisterNamed(&isolated, Category, "go-first", first); err != nil {
		t.Fatal(err)
	}
	if found, ok := GetProvider(&isolated); !ok || found != first {
		t.Fatal("a single named summarizer did not act as the default")
	}
	if err := bond.RegisterNamed(&isolated, Category, "go-second", second); err != nil {
		t.Fatal(err)
	}
	if HasProvider(&isolated) || !HasNamedProvider(&isolated, "go-second") || HasNamedProvider(&another, "go-second") {
		t.Fatal("ambiguous or foreign named summarizers escaped application scope")
	}
	if err := SetNamedProvider(&isolated, "go-second", second); err != nil {
		t.Fatal(err)
	}
	if found, ok := GetProvider(&isolated); !ok || found != second {
		t.Fatal("typed named registration did not fill an unconfigured default")
	}
	if err := SetProvider(&isolated, first); err != nil {
		t.Fatal(err)
	}
	providers, err := GetAllProviders(&isolated)
	if err != nil || len(providers) != 2 || providers["go-second"] != second {
		t.Fatal("the typed summarizer catalog lost a named provider")
	}
	delete(providers, "go-first")
	if found, err := RequireProvider(&isolated); err != nil || found != first || !HasNamedProvider(&isolated, "go-first") {
		t.Fatal("the returned summarizer catalog shared mutable registry state")
	}
}
