package roundrobin

import (
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/upstreambalancer"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestRoundRobinContract(t *testing.T) {
	now := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	balancer := New(Config{Clock: func() time.Time { return now }})
	first := upstreambalancer.Member{Host: "go-upstream-local", Port: 3001}
	second := upstreambalancer.Member{Host: "go-upstream-local", Port: 3002}
	third := upstreambalancer.Member{Host: "go-upstream-local", Port: 3003}
	choices := []upstreambalancer.Member{first, second, third}
	registry := &bond.Registry{}
	if err := bond.Register[upstreambalancer.Provider](registry, upstreambalancer.Category, balancer); err != nil {
		t.Fatal("default upstream selection could not be bonded")
	}
	provider, ok := bond.Get[upstreambalancer.Provider](registry, upstreambalancer.Category)
	if !ok || provider.Name() != "default" {
		t.Fatal("balancer registration lost its public contract")
	}
	expect := func(host string, want upstreambalancer.Member) {
		t.Helper()
		if actual, err := provider.Pick(host, choices); err != nil || actual != want {
			t.Fatalf("%s selected %v, want %v; %v", host, actual, want, err)
		}
	}
	expect("go-app-one", first)
	expect("go-app-two", first)
	expect("go-app-one", second)
	provider.NoteFailure(third)
	expect("go-app-one", first)
	provider.MarkDraining(second.Key())
	expect("go-app-one", first)
	if !provider.IsSuspect(third) || !provider.IsDraining(second) || provider.IsSuspect(first) {
		t.Fatal("health marks lost network address identity")
	}
	if got, err := provider.PickRetry("go-app-one", first, choices); err != nil || got != second {
		t.Fatal("a retry with only marked alternatives did not choose a different address")
	}
	now = now.Add(DefaultCooldown)
	if provider.IsSuspect(third) {
		t.Fatal("cooldown did not finish at the specified boundary")
	}
	if got, err := provider.PickRetry("go-app-one", first, choices); err != nil || got != third {
		t.Fatal("retry skipped a recovered, healthy alternate")
	}
	provider.NoteFailure(first)
	provider.NoteSuccess(first)
	provider.ClearDraining(second.Key())
	if provider.IsSuspect(first) || provider.IsDraining(second) {
		t.Fatal("lookup retained an explicitly cleared mark")
	}
	provider.MarkDraining(first.Key())
	choices[1].Draining = true
	provider.NoteFailure(third)
	expect("go-marked", first)
	expect("go-marked", choices[1])
	if got, err := provider.PickRetry("go-marked", first, []upstreambalancer.Member{first}); err != nil || got != first {
		t.Fatal("the sole configured upstream was lost during retry")
	}
	if _, err := provider.Pick("go-empty", nil); !errors.Is(err, upstreambalancer.ErrEmpty) {
		t.Fatal("missing members did not return a usable error")
	}
	provider.Reset()
	if provider.IsDraining(first) || provider.IsSuspect(third) {
		t.Fatal("reset retained health or drain records")
	}
	expect("go-app-one", first)
	zero := time.Duration(0)
	unlimited := New(Config{Clock: func() time.Time { return now }, Cooldown: &zero})
	unlimited.NoteFailure(first)
	if unlimited.IsSuspect(first) {
		t.Fatal("explicit zero cooldown did not disable failure marks")
	}
}

func TestRoundRobinSharedCursor(t *testing.T) {
	balancer := New(Config{})
	candidates := []upstreambalancer.Member{{Host: "go-loopback", Port: 3801}, {Host: "go-loopback", Port: 3802}}
	var all sync.WaitGroup
	results := make(chan int, 96)
	for range cap(results) {
		all.Go(func() {
			member, err := balancer.Pick("go-shared", candidates)
			if err != nil {
				t.Error("shared caller did not select a member")
			}
			results <- member.Port
		})
	}
	all.Wait()
	close(results)
	counts := map[int]int{}
	for port := range results {
		counts[port]++
	}
	if counts[3801] != 48 || counts[3802] != 48 {
		t.Fatal("parallel calls lost round-robin cursor updates")
	}
}
