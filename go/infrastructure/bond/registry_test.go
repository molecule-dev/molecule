package bond_test

import (
	"fmt"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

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
}
