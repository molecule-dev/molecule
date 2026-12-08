package bond_test

import (
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestRegistryStartupRequirements(t *testing.T) {
	registry := new(bond.Registry)
	for _, name := range []string{"go-z", "go-a", "go-named"} {
		if err := registry.ExpectSingleton(name); err != nil {
			t.Fatal(err)
		}
	}
	if err := bond.RegisterNamed(registry, "go-named", "go-provider", "go-value"); err != nil {
		t.Fatal(err)
	}
	if registry.IsBonded("go-named") || !registry.IsNamedBonded("go-named", "go-provider") {
		t.Fatal("an optional named provider satisfied an explicit singleton requirement")
	}
	if _, err := bond.RequireSingleton[string](registry, "go-named"); err == nil {
		t.Fatal("singleton lookup accepted a named-only provider")
	}
	var result *bond.UnsatisfiedRequirements
	if err := registry.Validate(); !errors.As(err, &result) || !slices.Equal(result.Missing, []string{"go-a", "go-z"}) ||
		!slices.Equal(result.NamedOnly, []string{"go-named"}) {
		t.Fatal("startup did not report all missing categories deterministically")
	}
	if err := bond.Register(registry, "go-named", "go-default"); err != nil || !registry.UnexpectSingleton("go-a") ||
		!registry.UnexpectSingleton("go-z") || registry.Validate() != nil {
		t.Fatal("removing optional requirements and installing an explicit default did not satisfy startup")
	}
	registry.Reset()
	if registry.IsNamedBonded("go-named", "go-provider") || registry.IsBonded("go-named") || registry.Validate() == nil {
		t.Fatal("reset did not clear registered providers while preserving required categories")
	}
	if err := new(bond.Registry).Validate(); err != nil {
		t.Fatal("startup requirements crossed into an independent application")
	}
}

func TestRegistry(t *testing.T) {
	var registry bond.Registry
	category := "test-category"
	if err := bond.RegisterNamed(&registry, category, "first", 1); err != nil {
		t.Fatal(err)
	}
	if value, ok := bond.Get[int](&registry, category); !ok || value != 1 {
		t.Fatal("sole named bond was not the default")
	}
	if err := bond.RegisterNamed(&registry, category, "second", 2); err != nil {
		t.Fatal(err)
	}
	if _, err := bond.Require[int](&registry, category); err == nil {
		t.Fatal("multiple named bonds should require explicit selection")
	}
	if err := bond.Register(&registry, category, 3); err != nil {
		t.Fatal(err)
	}
	if err := bond.Register(&registry, category, 4); err == nil {
		t.Fatal("duplicate default silently replaced a bond")
	}
	if err := bond.Replace(&registry, category, 5); err != nil {
		t.Fatal(err)
	}
	if value, err := bond.Require[int](&registry, category); err != nil || value != 5 {
		t.Fatalf("default not bound: %v %v", value, err)
	}
	if _, err := bond.RequireNamed[string](&registry, category, "first"); err == nil {
		t.Fatal("wrong interface type accepted")
	}
	snapshot, err := bond.Named[int](&registry, category)
	if err != nil || len(snapshot) != 2 {
		t.Fatalf("named providers: %v %v", snapshot, err)
	}
	delete(snapshot, "first")
	if !registry.RemoveNamed(category, "first") || registry.RemoveNamed(category, "first") {
		t.Fatal("snapshot or removal changed named registration incorrectly")
	}
	if err := bond.RegisterNamed(&registry, category, "nil", (*int)(nil)); err == nil {
		t.Fatal("typed nil accepted as provider")
	}
	if !registry.Remove(category) {
		t.Fatal("default removal failed")
	}
	registry.Clear(category)
	if _, ok := bond.Get[int](&registry, category); ok {
		t.Fatal("registry clear retained a bond")
	}
}

func TestRegistryConcurrent(t *testing.T) {
	var registry bond.Registry
	var group sync.WaitGroup
	for i := range 64 {
		group.Go(func() {
			name := fmt.Sprintf("go-%02d", i)
			if err := bond.RegisterNamed(&registry, "category", name, i); err != nil {
				t.Error(err)
			}
			if value, ok := bond.GetNamed[int](&registry, "category", name); !ok || value != i {
				t.Errorf("%s resolved to %v, %v", name, value, ok)
			}
		})
	}
	group.Wait()
	if providers, err := bond.Named[int](&registry, "category"); err != nil || len(providers) != 64 {
		t.Fatalf("registrations lost: %d %v", len(providers), err)
	}
	for i := range 64 {
		group.Go(func() {
			if err := bond.ReplaceNamedWithDefault(&registry, "category", fmt.Sprintf("go-%02d", i), i); err != nil {
				t.Error(err)
			}
			if _, ok := bond.GetSingleton[int](&registry, "category"); !ok {
				t.Error("named registration did not atomically install a default")
			}
		})
	}
	group.Wait()
	selected, _ := bond.GetSingleton[int](&registry, "category")
	if err := bond.ReplaceNamedWithDefault(&registry, "category", "go-other", -1); err != nil {
		t.Fatal(err)
	}
	if current, ok := bond.GetSingleton[int](&registry, "category"); !ok || current != selected {
		t.Fatal("a named replacement changed the explicit default")
	}
}

func TestRegistryConfigurationAndObservation(t *testing.T) {
	registry := new(bond.Registry)
	var events []bond.Event
	observer := func(event bond.Event) {
		_ = registry.IsBonded(event.Category)
		events = append(events, event)
	}
	registry.Configure(bond.Config{Strict: true, Observe: observer})
	const category = "go-observed"
	if err := bond.Bind(registry, category, "go-fixture-original"); err != nil {
		t.Fatal(err)
	}
	if err := bond.Bind(registry, category, "go-fixture-replacement"); err == nil {
		t.Fatal("strict configuration permitted a duplicate singleton")
	}
	if err := bond.BindNamed(registry, category, "go-a", "one"); err != nil || bond.BindNamed(registry, category, "go-a", "two") == nil {
		t.Fatal("strict configuration did not enforce a single provider per name")
	}
	registry.Configure(bond.Config{Observe: observer})
	if err := bond.Bind(registry, category, "go-fixture-replacement"); err != nil {
		t.Fatal(err)
	}
	if selected, ok := bond.GetSingleton[string](registry, category); !ok || selected != "go-fixture-replacement" {
		t.Fatal("configured replacement did not become active")
	}
	if err := bond.Bind[any](registry, category, nil); err != nil || registry.IsBonded(category) || !registry.IsNamedBonded(category, "go-a") {
		t.Fatal("an explicit singleton unbind removed the named provider")
	}
	registry.Clear(category)
	if !slices.Equal(events, []bond.Event{{Operation: bond.Bonded, Category: category}, {Operation: bond.Bonded, Category: category, Name: "go-a"},
		{Operation: bond.Bonded, Category: category}, {Operation: bond.Unbonded, Category: category}, {Operation: bond.Cleared, Category: category}}) {
		t.Fatal("registration diagnostics contained unsuccessful or missing operations")
	}
	registry.Configure(bond.Config{Observe: func(bond.Event) { panic("go-fixture-observer") }})
	if err := bond.Bind(registry, category, 1); err != nil || !registry.IsBonded(category) {
		t.Fatal("a failing diagnostics observer disrupted registration")
	}
}
