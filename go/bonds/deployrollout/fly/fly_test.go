package fly

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

const (
	firstID  = "ab1234567890cd"
	secondID = "cd1234567890ab"
)

func TestFlyctlUsesOwnedWorkingDirectoryAndSanitizesFailures(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX flyctl fixture")
	}
	root := t.TempDir()
	project := filepath.Join(root, "go-fly-project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "flyctl"), []byte(`#!/bin/sh
case "$1" in
  explain) printf '%s\n%s\n' "${PWD##*/}" "$2" ;;
  fail) printf 'go-private-flyctl-diagnostic\n' >&2; exit 7 ;;
  *) exit 2 ;;
esac
`), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	run := Flyctl(project)
	if out, err := run(t.Context(), []string{"explain", "go single argument"}); err != nil || string(out) != "go-fly-project\ngo single argument\n" {
		t.Fatal("the Fly runner changed the working directory or split an argument")
	}
	if _, err := run(t.Context(), []string{"fail"}); err == nil || strings.Contains(err.Error(), "go-private-flyctl-diagnostic") {
		t.Fatal("the Fly runner did not return a safe command failure")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := run(canceled, []string{"explain"}); !errors.Is(err, context.Canceled) {
		t.Fatal("the Fly runner lost the caller's cancellation")
	}
}

func TestFlyMachineReadinessTargets(t *testing.T) {
	const payload = `[
	{"id":"ab1234567890cd","instance_id":"v1","state":"started","config":{
	  "image":{"registry":"registry.example.test","repository":"go-app","digest":"sha256:go-image"},
	  "services":[{"checks":[{"grace_period":"500ms"},{"grace_period":"1m3s"},{"grace_period":120000}]}]}},
	{"id":"cd1234567890ab","version":"v2","state":"started",
	  "image_ref":"registry.example.test/go-app@sha256:go-image","config":{"image":{"tag":"unreadable"}}}
	]`
	machines, err := ParseMachineList([]byte(payload))
	if err != nil || len(machines) != 2 || machines[0].GracePeriod != 63*time.Second || machines[1].GracePeriod != 0 {
		t.Fatalf("Fly listing: %+v %v", machines, err)
	}
	target, err := AssertHomogeneous(machines)
	if err != nil || target.ImageRef != "registry.example.test/go-app@sha256:go-image" ||
		!reflect.DeepEqual(target.IDs, []string{firstID, secondID}) || target.MachineVersions[secondID] != "v2" {
		t.Fatalf("Fly target: %+v %v", target, err)
	}
	machines[1].ImageRef = "mixed"
	if _, err := AssertHomogeneous(machines); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatalf("accepted machines from different builds: %v", err)
	}
	machines[1] = machines[0]
	if _, err := AssertHomogeneous(machines); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatalf("accepted duplicated machine: %v", err)
	}
	machines[0].State = "stopped"
	if _, err := AssertHomogeneous(machines[:1]); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatalf("accepted stopped machine: %v", err)
	}
	for _, invalid := range []string{"null", "{}", "["} {
		if _, err := ParseMachineList([]byte(invalid)); !errors.Is(err, errOutput) {
			t.Fatalf("accepted malformed machine listing: %v", err)
		}
	}
	if ParseFlyDuration("1h30m") != 90*time.Minute || ParseFlyDuration("500ms") != 500*time.Millisecond || ParseFlyDuration("x500ms") != 0 {
		t.Fatal("Fly service check duration parsing changed")
	}
}

type flyFixture struct {
	commands [][]string
	state    string
}

func (f *flyFixture) run(_ context.Context, args []string) ([]byte, error) {
	f.commands = append(f.commands, append([]string(nil), args...))
	switch args[1] {
	case "list":
		return fmt.Appendf(nil, `[{"id":%q,"state":%q}]`, firstID, f.state), nil
	case "restart":
		f.state = "suspended"
	case "start":
		f.state = "started"
	case "stop":
		f.state = "stopped"
	case "destroy":
		f.state = "destroyed"
	default:
		return nil, errors.New("unexpected Fly command")
	}
	return nil, nil
}

func TestFlyInPlaceRestartAndRecovery(t *testing.T) {
	ctx := t.Context()
	f := &flyFixture{state: "started"}
	var restored string
	opts := InPlaceOptions{
		Options: Options{App: "go-fixture-app", Run: f.run},
		IsServing: func(_ context.Context, id string) (bool, error) {
			return id == firstID && f.state == "started", nil
		},
		Restore: func(_ context.Context, id string) error {
			restored = id
			return nil
		},
		Poll: time.Millisecond, RestartBudget: time.Second,
	}
	provider, err := NewInPlace(opts)
	if err != nil {
		t.Fatal(err)
	}
	machine := deployrollout.Instance{ID: firstID}
	if err := provider.Replace(ctx, machine); err != nil {
		t.Fatal(err)
	}
	ready, err := provider.IsServing(ctx, machine)
	if err != nil || !ready {
		t.Fatalf("restarted Fly app: ready=%t err=%v", ready, err)
	}
	if err := provider.Restore(ctx, machine); err != nil || restored != firstID {
		t.Fatalf("restore callback: %v", err)
	}
	want := [][]string{
		{"machine", "restart", firstID, "--app", opts.App},
		{"machine", "list", "--app", opts.App, "--json"},
		{"machine", "start", firstID, "--app", opts.App},
		{"machine", "list", "--app", opts.App, "--json"},
	}
	if !reflect.DeepEqual(f.commands, want) {
		t.Fatalf("Fly restart command sequence: %+v", f.commands)
	}
	if err := provider.Replace(ctx, deployrollout.Instance{ID: "--app"}); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatalf("invalid instance ID was accepted: %v", err)
	}
	if len(f.commands) != len(want) {
		t.Fatal("invalid machine reached CLI")
	}
}

func TestFlyReplacementLifecycle(t *testing.T) {
	ctx := t.Context()
	f := &flyFixture{state: "started"}
	var membership []string
	opts := ReplacementOptions{
		Options: Options{App: "go-fixture-app", Run: f.run},
		Launch: func(_ context.Context, index int) (Machine, error) {
			if index != 5 {
				return Machine{}, errors.New("wrong copy index")
			}
			return Machine{Instance: deployrollout.Instance{ID: firstID, UpstreamURL: "https://go-fixture.example.test"}, State: "started"}, nil
		},
		IsServing: func(_ context.Context, machine Machine) (bool, error) {
			return machine.State == "started" && machine.UpstreamURL == "https://go-fixture.example.test", nil
		},
		Join: func(_ context.Context, machine Machine) error {
			membership = append(membership, "join/"+machine.ID)
			return nil
		},
		Leave: func(_ context.Context, machine Machine) error {
			membership = append(membership, "leave/"+machine.ID)
			return nil
		},
		Poll: time.Millisecond,
	}
	provider, err := NewReplacement(opts)
	if err != nil {
		t.Fatal(err)
	}
	ref, err := provider.Create(ctx, 5)
	if err != nil || ref.ID != firstID {
		t.Fatalf("Fly launch: %+v %v", ref, err)
	}
	all, err := provider.List(ctx)
	if err != nil || len(all) != 1 || all[0] != ref {
		t.Fatalf("list lost the routable address: %+v %v", all, err)
	}
	ready, err := provider.WaitReady(ctx, ref, time.Second)
	if err != nil || !ready {
		t.Fatalf("boot gate: ready=%t err=%v", ready, err)
	}
	for _, action := range []func(context.Context, deployrollout.Instance) error{provider.Join, provider.Leave} {
		if err := action(ctx, ref); err != nil {
			t.Fatal(err)
		}
	}
	if err := provider.Drain(ctx, ref, 0); err != nil || len(f.commands) != 1 || f.state != "started" {
		t.Fatal("a zero drain budget sent a Fly stop command")
	}
	if err := provider.Drain(ctx, ref, time.Second); err != nil {
		t.Fatal(err)
	}
	if err := provider.Destroy(ctx, ref); err != nil {
		t.Fatal(err)
	}
	wantCommands := [][]string{
		{"machine", "list", "--app", opts.App, "--json"},
		{"machine", "stop", firstID, "--app", opts.App},
		{"machine", "list", "--app", opts.App, "--json"},
		{"machine", "destroy", firstID, "--app", opts.App, "--force"},
	}
	if !reflect.DeepEqual(f.commands, wantCommands) || !reflect.DeepEqual(membership, []string{"join/" + firstID, "leave/" + firstID}) {
		t.Fatalf("Fly lifecycle did not preserve routing and CLI operations: member=%v commands=%v", membership, f.commands)
	}
}

func TestFlyWaitReadyKeepsCallerAndProbeTimeoutsDistinct(t *testing.T) {
	provider, err := NewReplacement(ReplacementOptions{
		Options: Options{App: "go-fixture-app"},
		Launch:  func(context.Context, int) (Machine, error) { return Machine{}, nil },
		IsServing: func(ctx context.Context, _ Machine) (bool, error) {
			<-ctx.Done()
			return false, ctx.Err()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	instance := deployrollout.Instance{ID: firstID}
	if ready, err := provider.WaitReady(t.Context(), instance, time.Millisecond); ready || err != nil {
		t.Fatal("a timed-out probe did not return an unready instance")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if ready, err := provider.WaitReady(canceled, instance, time.Second); ready || !errors.Is(err, context.Canceled) {
		t.Fatal("a canceled rollout did not return the caller's cancellation")
	}
}
