package defaultrollout

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

type fixture struct {
	listed  []deployrollout.Instance
	serving map[string]bool
	events  []string
	fail    map[string]error
}

var errFixture = errors.New("fixture failure")

func instances(ids ...string) []deployrollout.Instance {
	items := make([]deployrollout.Instance, 0, len(ids))
	for _, id := range ids {
		items = append(items, deployrollout.Instance{ID: id, UpstreamURL: "https://" + id + ".example.test"})
	}
	return items
}

func newFixture(ids ...string) *fixture {
	f := &fixture{listed: instances(ids...), serving: map[string]bool{}, fail: map[string]error{}}
	for _, id := range ids {
		f.serving[id] = true
	}
	return f
}

func (f *fixture) note(ctx context.Context, operation, id string) error {
	key := operation + "/" + id
	f.events = append(f.events, key)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return f.fail[key]
}

func (f *fixture) Create(ctx context.Context, index int) (deployrollout.Instance, error) {
	id := fmt.Sprintf("copy-%d", index)
	return instances(id)[0], f.note(ctx, "create", id)
}

func (f *fixture) WaitReady(ctx context.Context, instance deployrollout.Instance, wait time.Duration) (bool, error) {
	if wait <= 0 {
		return false, errFixture
	}
	err := f.note(ctx, "ready", instance.ID)
	return err == nil, err
}

func (f *fixture) Join(ctx context.Context, instance deployrollout.Instance) error {
	f.serving[instance.ID] = true
	return f.note(ctx, "join", instance.ID)
}

func (f *fixture) Leave(ctx context.Context, instance deployrollout.Instance) error {
	if err := f.note(ctx, "leave", instance.ID); err != nil {
		return err
	}
	f.serving[instance.ID] = false
	return nil
}

func (f *fixture) Drain(ctx context.Context, instance deployrollout.Instance, _ time.Duration) error {
	return f.note(ctx, "drain", instance.ID)
}

func (f *fixture) Destroy(ctx context.Context, instance deployrollout.Instance) error {
	if f.serving[instance.ID] {
		return errors.New("cannot destroy a routable machine")
	}
	return f.note(ctx, "destroy", instance.ID)
}

func (f *fixture) List(ctx context.Context) ([]deployrollout.Instance, error) {
	return f.listed, f.note(ctx, "list", "")
}

func (f *fixture) IsServing(ctx context.Context, instance deployrollout.Instance) (bool, error) {
	return f.serving[instance.ID], f.note(ctx, "probe", instance.ID)
}

func (f *fixture) Replace(ctx context.Context, instance deployrollout.Instance) error {
	return f.note(ctx, "replace", instance.ID)
}

func (f *fixture) Restore(ctx context.Context, instance deployrollout.Instance) error {
	return f.note(ctx, "restore", instance.ID)
}

func operations(events []string) []string {
	var selected []string
	for _, event := range events {
		if event != "list/" && !strings.HasPrefix(event, "probe/") {
			selected = append(selected, event)
		}
	}
	return selected
}

func expectAbort(t *testing.T, err error, step deployrollout.Step, id string) *deployrollout.AbortError {
	t.Helper()
	var aborted *deployrollout.AbortError
	if !errors.Is(err, deployrollout.ErrAborted) || !errors.As(err, &aborted) || aborted.Step != step || aborted.FailedID != id {
		t.Fatalf("abort at %s/%s: %v", step, id, err)
	}
	return aborted
}

func TestRolloutGrowReadyThenShrink(t *testing.T) {
	ctx := context.Background()
	f := newFixture("old-1", "old-2")
	out, err := (Provider{}).Run(ctx, deployrollout.Options{
		Provider: f, Current: f.listed, Policy: deployrollout.Policy{Replicas: 3, MinHealthy: 2},
	})
	want := []string{"create/copy-0", "ready/copy-0", "join/copy-0", "create/copy-1", "ready/copy-1", "join/copy-1",
		"leave/old-1", "drain/old-1", "destroy/old-1", "leave/old-2", "drain/old-2", "destroy/old-2"}
	if err != nil || out.Status != deployrollout.Completed || len(out.Created) != 2 || len(out.Retired) != 2 || !reflect.DeepEqual(operations(f.events), want) {
		t.Fatalf("unexpected rollout: %+v %v operations=%v", out, err, f.events)
	}
	f.listed = instances("copy-0", "copy-1")
	f.events = nil
	out, err = (Provider{}).Run(ctx, deployrollout.Options{
		Provider: f, Current: f.listed, Policy: deployrollout.Policy{Replicas: 2},
	})
	if err != nil || len(out.Upstreams) != 2 || len(operations(f.events)) != 0 {
		t.Fatalf("resume changed machines: %+v %v operations=%v", out, err, f.events)
	}
}

func TestRolloutRollbackKeepsOldCapacity(t *testing.T) {
	ctx := context.Background()
	f := newFixture("old-1", "old-2")
	f.fail["join/copy-1"] = errFixture
	out, err := (Provider{}).Run(ctx, deployrollout.Options{
		Provider: f, Current: f.listed, Policy: deployrollout.Policy{Replicas: 3},
	})
	aborted := expectAbort(t, err, deployrollout.Join, "copy-1")
	want := []string{"create/copy-0", "ready/copy-0", "join/copy-0", "create/copy-1", "ready/copy-1", "join/copy-1",
		"leave/copy-1", "destroy/copy-1", "leave/copy-0", "destroy/copy-0"}
	if out.Status != deployrollout.Aborted || !errors.Is(err, errFixture) || !reflect.DeepEqual(aborted.RolledBack, []string{"copy-1", "copy-0"}) ||
		!reflect.DeepEqual(operations(f.events), want) || !f.serving["old-1"] || !f.serving["old-2"] {
		t.Fatalf("rollback: %+v %v events=%v", out, err, f.events)
	}

	f = newFixture("old-1", "old-2")
	out, err = (Provider{}).Run(ctx, deployrollout.Options{
		Provider: f, Current: f.listed, Policy: deployrollout.Policy{Replicas: 2, MinHealthy: 2, DisableResume: true},
	})
	expectAbort(t, err, deployrollout.Capacity, "old-1")
	if len(out.Retired) != 0 || !f.serving["old-1"] || !f.serving["old-2"] {
		t.Fatalf("capacity floor lost old machines: %+v events=%v", out, f.events)
	}
}

func TestRolloutRetirementFailuresAndCancellation(t *testing.T) {
	f := newFixture("old-1", "old-2")
	f.fail["leave/old-1"] = errFixture
	out, err := (Provider{}).Run(context.Background(), deployrollout.Options{
		Provider: f, Current: f.listed, Policy: deployrollout.Policy{Replicas: 3},
	})
	if err != nil || len(out.Failures) != 1 || out.Failures[0].Step != deployrollout.Leave || len(out.Retired) != 1 ||
		out.Retired[0].ID != "old-2" || !f.serving["old-1"] {
		t.Fatalf("retirement failure: %+v %v events=%v", out, err, f.events)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f = newFixture("old")
	out, err = (Provider{}).Run(ctx, deployrollout.Options{
		Provider: f, Current: f.listed, Policy: deployrollout.Policy{Replicas: 3},
		Hooks: deployrollout.Hooks{Progress: func(string) { cancel() }},
	})
	expectAbort(t, err, deployrollout.Canceled, "")
	if !errors.Is(err, context.Canceled) || !reflect.DeepEqual(out.RolledBack, []string{"copy-0"}) || !f.serving["old"] {
		t.Fatalf("canceled context prevented cleanup: %+v %v events=%v", out, err, f.events)
	}
}

func TestRolloutCancelsAfterTheLastCopyJoins(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	provider := newFixture()
	out, err := (Provider{}).Run(ctx, deployrollout.Options{
		Provider: provider,
		Policy:   deployrollout.Policy{Replicas: 2, DisableResume: true},
		Hooks:    deployrollout.Hooks{Progress: func(string) { cancel() }},
	})
	expectAbort(t, err, deployrollout.Canceled, "")
	if !errors.Is(err, context.Canceled) || !reflect.DeepEqual(out.RolledBack, []string{"copy-0"}) || provider.serving["copy-0"] {
		t.Fatal("cancellation returned success or left a tentative copy in service")
	}
}

func TestRolloutResumeWithFailedListingAndSummary(t *testing.T) {
	provider := newFixture("go-old")
	provider.fail["list/"] = errFixture
	out, err := (Provider{}).Run(t.Context(), deployrollout.Options{
		Provider: provider,
		Current:  provider.listed,
		Policy:   deployrollout.Policy{Replicas: 2},
	})
	if err != nil || len(out.Retired) != 1 || len(out.Upstreams) != 1 {
		t.Fatalf("a failed optional listing prevented the rollout: %v", err)
	}
	if text := DescribeRolloutResult(out, 2); text != "Running 2 copies of this app. Replaced 1 old copy one at a time. Each was told to finish its requests first." {
		t.Fatal("the rollout summary changed its wording or singular count")
	}
	if text := DescribeRolloutResult(out, 1); text != "" {
		t.Fatal("a single-copy rollout unexpectedly produced a summary")
	}
	if text := DescribeRolloutResult(deployrollout.Outcome{}, 3); text != "Running 3 copies of this app. Replaced 0 old copies one at a time. Each was told to finish its requests first." {
		t.Fatal("the rollout summary changed its wording or plural count")
	}
}

type timedRolloutFixture struct {
	*fixture
	stallList  bool
	stallProbe string
}

func (f timedRolloutFixture) List(ctx context.Context) ([]deployrollout.Instance, error) {
	if f.stallList {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return f.fixture.List(ctx)
}

func (f timedRolloutFixture) IsServing(ctx context.Context, instance deployrollout.Instance) (bool, error) {
	if instance.ID == f.stallProbe {
		<-ctx.Done()
		return false, ctx.Err()
	}
	return f.fixture.IsServing(ctx, instance)
}

func TestGrowRolloutBoundsListingAndCapacityProbes(t *testing.T) {
	const timeout = 20 * time.Millisecond
	t.Run("resume-fallback", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		provider := timedRolloutFixture{fixture: newFixture("go-old"), stallList: true}
		out, err := (Provider{}).Run(ctx, deployrollout.Options{
			Provider: provider, Current: provider.listed,
			Policy: deployrollout.Policy{Replicas: 2, ReadinessTimeout: timeout},
		})
		if err != nil || ctx.Err() != nil || len(out.Retired) != 1 || len(out.Upstreams) != 1 {
			t.Fatal("a stalled resume listing consumed the caller's rollout deadline")
		}
	})
	t.Run("protect-old-capacity", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		provider := timedRolloutFixture{fixture: newFixture("go-old"), stallProbe: "copy-0"}
		out, err := (Provider{}).Run(ctx, deployrollout.Options{
			Provider: provider, Current: provider.listed,
			Policy: deployrollout.Policy{Replicas: 2, ReadinessTimeout: timeout},
		})
		expectAbort(t, err, deployrollout.Capacity, "go-old")
		if ctx.Err() != nil || !provider.serving["go-old"] || !reflect.DeepEqual(out.RolledBack, []string{"copy-0"}) {
			t.Fatal("the rollout changed the old set or failed to remove the unconfirmed replacement")
		}
	})
}

func TestInPlaceRolloutCapacityAndRollback(t *testing.T) {
	ctx := context.Background()
	f := newFixture("a", "b", "c")
	f.fail["replace/b"] = errFixture
	f.fail["restore/b"] = errFixture
	out, err := (Provider{}).RunInPlace(ctx, deployrollout.InPlaceOptions{Provider: f})
	aborted := expectAbort(t, err, deployrollout.Replace, "b")
	if !reflect.DeepEqual(out.Applied, []string{"a"}) || !reflect.DeepEqual(aborted.RolledBack, []string{"a"}) ||
		len(aborted.RollbackFailures) != 1 || aborted.RollbackFailures[0].Instance.ID != "b" ||
		!reflect.DeepEqual(operations(f.events), []string{"replace/a", "replace/b", "restore/b", "restore/a"}) {
		t.Fatalf("in-place rollback: %+v %v events=%v", out, err, f.events)
	}
	f = newFixture("a", "b")
	f.serving["b"] = false
	_, err = (Provider{}).RunInPlace(ctx, deployrollout.InPlaceOptions{Provider: f})
	expectAbort(t, err, deployrollout.Capacity, "a")
	if len(operations(f.events)) != 0 {
		t.Fatalf("operation ignored capacity: %v", f.events)
	}
}

func TestInPlaceRolloutSoakAndPolicy(t *testing.T) {
	ctx := context.Background()
	start := time.Unix(1600000000, 0)
	now := start
	probes := 0
	out, err := (Provider{}).RunInPlace(ctx, deployrollout.InPlaceOptions{
		Machines: instances("a"),
		Apply:    func(context.Context, deployrollout.Instance) error { return nil },
		ProbeServing: func(context.Context, string) (bool, error) {
			probes++
			return probes != 2, nil
		},
		Policy: deployrollout.Policy{
			Soak: 3 * time.Second, SoakProbe: time.Second, SoakGrace: 10 * time.Second, Rollback: deployrollout.None,
		},
		Hooks: deployrollout.Hooks{
			Now: func() time.Time { return now },
			Sleep: func(_ context.Context, d time.Duration) error {
				now = now.Add(d)
				return nil
			},
		},
	})
	if err != nil || probes != 6 || now.Sub(start) != 5*time.Second || !reflect.DeepEqual(out.Applied, []string{"a"}) {
		t.Fatalf("soak accepted discontinuous health: %+v %v probes=%d after=%s", out, err, probes, now.Sub(start))
	}
	zero := 0
	policy, err := ResolvePolicy(deployrollout.Policy{MaxUnavailable: &zero}, 3)
	if err != nil || policy.Replicas != 3 || policy.MinHealthy != 3 || policy.Drain != 25*time.Second ||
		policy.ReadinessTimeout != 120*time.Second || policy.SoakProbe != 2*time.Second || policy.Rollback != deployrollout.Reverse || !policy.Resume {
		t.Fatalf("default policy: %+v %v", policy, err)
	}
	past := -time.Second
	if _, err := ResolvePolicy(deployrollout.Policy{Drain: &past}, 3); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatalf("accepted negative duration: %v", err)
	}
}

func TestRolloutSoakStartsOnTheFirstPositiveProbe(t *testing.T) {
	clock := time.Time{}
	hooks := prepareHooks(deployrollout.Hooks{
		Now: func() time.Time { return clock },
		Sleep: func(_ context.Context, interval time.Duration) error {
			clock = clock.Add(interval)
			return nil
		},
	})
	policy := ResolvedPolicy{Soak: time.Second, SoakProbe: time.Second, SoakGrace: time.Second}
	probe := func(context.Context, deployrollout.Instance) (bool, error) { return true, nil }
	if healthy, err := hooks.soak(t.Context(), deployrollout.Instance{ID: "go-replica"}, probe, policy); err != nil || !healthy {
		t.Fatalf("soak failed to count its initial observation: %v", err)
	}
}

func TestInPlaceRolloutSoakBoundsBlockingProbe(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	var restored []string
	_, err := (Provider{}).RunInPlace(ctx, deployrollout.InPlaceOptions{
		Machines: instances("go-replica"),
		Apply:    func(context.Context, deployrollout.Instance) error { return nil },
		Rollback: func(ctx context.Context, machine deployrollout.Instance) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			restored = append(restored, machine.ID)
			return nil
		},
		ProbeServing: func(ctx context.Context, _ string) (bool, error) {
			<-ctx.Done()
			return false, ctx.Err()
		},
		Policy: deployrollout.Policy{Soak: 5 * time.Millisecond, SoakGrace: 20 * time.Millisecond},
	})
	abort := expectAbort(t, err, deployrollout.Ready, "go-replica")
	if ctx.Err() != nil || !errors.Is(abort, context.DeadlineExceeded) || !reflect.DeepEqual(restored, []string{"go-replica"}) {
		t.Fatal("a blocking soak probe exhausted the rollout context or prevented rollback")
	}
}

type noProbeFixture struct {
	inner *fixture
}

func (n noProbeFixture) Create(ctx context.Context, index int) (deployrollout.Instance, error) {
	return n.inner.Create(ctx, index)
}
func (n noProbeFixture) WaitReady(ctx context.Context, inst deployrollout.Instance, d time.Duration) (bool, error) {
	return n.inner.WaitReady(ctx, inst, d)
}
func (n noProbeFixture) Join(ctx context.Context, inst deployrollout.Instance) error {
	return n.inner.Join(ctx, inst)
}
func (n noProbeFixture) Leave(ctx context.Context, inst deployrollout.Instance) error {
	return n.inner.Leave(ctx, inst)
}
func (n noProbeFixture) Drain(ctx context.Context, inst deployrollout.Instance, d time.Duration) error {
	return n.inner.Drain(ctx, inst, d)
}
func (n noProbeFixture) Destroy(ctx context.Context, inst deployrollout.Instance) error {
	return n.inner.Destroy(ctx, inst)
}

func TestGrowRolloutDrainAndDestroyFailures(t *testing.T) {
	f := newFixture("old-1", "old-2")
	f.fail["drain/old-1"] = errFixture
	f.fail["destroy/old-2"] = errFixture
	out, err := (Provider{}).Run(t.Context(), deployrollout.Options{
		Provider: f,
		Current:  f.listed,
		Policy:   deployrollout.Policy{Replicas: 3, Drain: new(time.Duration)},
	})
	if err != nil || out.Status != deployrollout.Completed {
		t.Fatalf("retirement drain/destroy failure aborted rollout: %+v %v", out, err)
	}
	// A failed drain after leave still destroys old-1 and records the drain failure.
	// A failed destroy on old-2 records the destroy failure without stopping the rollout.
	if len(out.Retired) != 1 || out.Retired[0].ID != "old-1" || f.serving["old-1"] {
		t.Fatalf("failed drain did not proceed to destroy old-1: retired=%+v events=%v", out.Retired, f.events)
	}
	if len(out.Failures) != 2 ||
		out.Failures[0].Step != deployrollout.Drain || out.Failures[0].Instance.ID != "old-1" ||
		out.Failures[1].Step != deployrollout.Destroy || out.Failures[1].Instance.ID != "old-2" {
		t.Fatalf("unexpected retirement failures: %+v", out.Failures)
	}
}

func TestGrowRolloutSoakPrimaryCapacityAndEdgeCases(t *testing.T) {
	// Soak without ServingProbe is rejected.
	if _, err := (Provider{}).Run(t.Context(), deployrollout.Options{
		Provider: noProbeFixture{newFixture("old-1")},
		Current:  instances("old-1"),
		Policy:   deployrollout.Policy{Replicas: 2, Soak: time.Second},
	}); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatalf("soak without probe = %v, want ErrInput", err)
	}

	// Single-replica deploy is a no-op.
	single := newFixture("old-1")
	out, err := (Provider{}).Run(t.Context(), deployrollout.Options{
		Provider: single,
		Current:  single.listed,
		Policy:   deployrollout.Policy{Replicas: 1, DisableResume: true},
	})
	if err != nil || out.Status != deployrollout.Completed || len(operations(single.events)) != 0 {
		t.Fatalf("single-replica rollout changed instances: %+v %v events=%v", out, err, single.events)
	}

	// PrimaryServing counts toward MinHealthy capacity floor.
	withPrimary := newFixture("old-1", "old-2")
	out, err = (Provider{}).Run(t.Context(), deployrollout.Options{
		Provider:       withPrimary,
		Current:        withPrimary.listed,
		PrimaryServing: true,
		Policy:         deployrollout.Policy{Replicas: 2, MinHealthy: 2, DisableResume: true},
	})
	if err != nil || len(out.Retired) != 2 || len(out.Upstreams) != 1 {
		t.Fatalf("PrimaryServing did not count toward MinHealthy: %+v %v", out, err)
	}

	// Resume does not short-circuit when provider lists MORE instances than target replicas.
	oversized := newFixture("a", "b", "c")
	out, err = (Provider{}).Run(t.Context(), deployrollout.Options{
		Provider: oversized,
		Current:  instances("old-1"),
		Policy:   deployrollout.Policy{Replicas: 2},
	})
	if err != nil || len(out.Retired) != 1 || len(out.Upstreams) != 1 {
		t.Fatalf("oversized list short-circuited resume: %+v %v", out, err)
	}

	// Grow-then-shrink soak advances virtual clock across replicas; transient IsCanceled error and panicking Progress do not abort.
	clock := time.Unix(1_700_000_000, 0)
	f := newFixture("old-1")
	var createTimes []time.Duration
	start := clock
	wrapped := &soakCreateRecorder{fixture: f, now: func() time.Time { return clock }, onCreate: func(at time.Time) {
		createTimes = append(createTimes, at.Sub(start))
	}}
	out, err = (Provider{}).Run(t.Context(), deployrollout.Options{
		Provider: wrapped,
		Current:  instances("old-1"),
		Policy:   deployrollout.Policy{Replicas: 3, Soak: 10 * time.Second, SoakProbe: 2 * time.Second, DisableResume: true},
		Hooks: deployrollout.Hooks{
			Now:        func() time.Time { return clock },
			Sleep:      func(_ context.Context, d time.Duration) error { clock = clock.Add(d); return nil },
			IsCanceled: func(context.Context) (bool, error) { return true, errors.New("transient cancel probe error") },
			Progress:   func(string) { panic("broken log sink") },
		},
	})
	if err != nil || len(out.Upstreams) != 2 || len(createTimes) != 2 || createTimes[0] != 0 || createTimes[1] != 10*time.Second {
		t.Fatalf("grow soak timing: out=%+v err=%v createTimes=%v", out, err, createTimes)
	}
}

type soakCreateRecorder struct {
	*fixture
	now      func() time.Time
	onCreate func(time.Time)
}

func (s *soakCreateRecorder) Create(ctx context.Context, index int) (deployrollout.Instance, error) {
	s.onCreate(s.now())
	return s.fixture.Create(ctx, index)
}

func TestInPlaceRolloutSoakGraceBetweenAndBounds(t *testing.T) {
	// ResolvePolicy allows SoakGrace < Soak (matching TypeScript resolveRolloutPolicy).
	resolved, err := ResolvePolicy(deployrollout.Policy{Soak: 30 * time.Second, SoakGrace: 6 * time.Second, SoakProbe: 2 * time.Second}, 2)
	if err != nil || resolved.Soak != 30*time.Second || resolved.SoakGrace != 6*time.Second {
		t.Fatalf("ResolvePolicy SoakGrace < Soak: %+v %v", resolved, err)
	}

	// Unhealthy instance during soak with SoakGrace < Soak aborts with Ready and rolls back.
	clock := time.Unix(1_700_000_000, 0)
	var rolledBack []string
	var probeCalls int
	_, err = (Provider{}).RunInPlace(t.Context(), deployrollout.InPlaceOptions{
		Machines: instances("m1", "m2"),
		Apply:    func(context.Context, deployrollout.Instance) error { return nil },
		Rollback: func(_ context.Context, inst deployrollout.Instance) error {
			rolledBack = append(rolledBack, inst.ID)
			return nil
		},
		ProbeServing: func(_ context.Context, id string) (bool, error) {
			if id == "m1" {
				probeCalls++
				return false, errors.New("probe error")
			}
			return true, nil
		},
		Policy: deployrollout.Policy{Soak: 30 * time.Second, SoakGrace: 6 * time.Second, SoakProbe: 2 * time.Second},
		Hooks: deployrollout.Hooks{
			Now:   func() time.Time { return clock },
			Sleep: func(_ context.Context, d time.Duration) error { clock = clock.Add(d); return nil },
		},
	})
	aborted := expectAbort(t, err, deployrollout.Ready, "m1")
	if probeCalls == 0 || !reflect.DeepEqual(rolledBack, []string{"m1"}) || !reflect.DeepEqual(aborted.RolledBack, []string{"m1"}) {
		t.Fatalf("in-place soak grace abort: calls=%d rolledBack=%v abort=%+v", probeCalls, rolledBack, aborted)
	}

	// Between pauses only between instances (not after last), and Rollback=None skips restore.
	var sleeps []time.Duration
	out, err := (Provider{}).RunInPlace(t.Context(), deployrollout.InPlaceOptions{
		Machines:     instances("m1", "m2", "m3"),
		Apply:        func(context.Context, deployrollout.Instance) error { return nil },
		ProbeServing: func(context.Context, string) (bool, error) { return true, nil },
		Policy:       deployrollout.Policy{Rollback: deployrollout.None},
		Between:      5 * time.Second,
		Hooks: deployrollout.Hooks{
			Sleep: func(_ context.Context, d time.Duration) error { sleeps = append(sleeps, d); return nil },
		},
	})
	if err != nil || !reflect.DeepEqual(out.Applied, []string{"m1", "m2", "m3"}) || !reflect.DeepEqual(sleeps, []time.Duration{5 * time.Second, 5 * time.Second}) {
		t.Fatalf("Between pause: out=%+v err=%v sleeps=%v", out, err, sleeps)
	}

	// Capacity failure on 2nd instance rolls back 1st instance; hanging sibling probe is bounded by ReadinessTimeout.
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	rolledBack = nil
	_, err = (Provider{}).RunInPlace(ctx, deployrollout.InPlaceOptions{
		Machines: instances("m1", "m2"),
		Apply:    func(context.Context, deployrollout.Instance) error { return nil },
		Rollback: func(rctx context.Context, inst deployrollout.Instance) error {
			if rctx.Err() != nil {
				return rctx.Err()
			}
			rolledBack = append(rolledBack, inst.ID)
			return nil
		},
		ProbeServing: func(pctx context.Context, id string) (bool, error) {
			if id == "m1" {
				<-pctx.Done()
				return false, pctx.Err()
			}
			return true, nil
		},
		Policy: deployrollout.Policy{ReadinessTimeout: 20 * time.Millisecond},
	})
	expectAbort(t, err, deployrollout.Capacity, "m2")
	if ctx.Err() != nil || !reflect.DeepEqual(rolledBack, []string{"m1"}) {
		t.Fatalf("bounded sibling probe failure: ctxErr=%v rolledBack=%v", ctx.Err(), rolledBack)
	}
}
