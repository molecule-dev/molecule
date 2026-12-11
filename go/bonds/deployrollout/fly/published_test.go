package fly

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

func TestFlyMachinesRecoverOptionalPublishedMetadata(t *testing.T) {
	const payload = `[
  {"id":"ab1234567890cd","state":"started","instance_id":"go-v1",
    "image_ref":"registry.example.test/go-app:stale", "config":{
      "image":{"registry":"registry.example.test","repository":"go-app","digest":"sha256:go-digest","tag":42},
      "services":[null,{"checks":[false,{"grace_period":"500ms"}]},{"checks":{},"ignored":true},{"checks":[{"grace_period":"3s"},{"grace_period":10000}]}]}},
  {"id":"cd1234567890ab","state":"started","instance_id":42,"version":"go-v2",
    "image_ref":{"registry":"registry.example.test","repository":"go-app","digest":"sha256:go-digest"},"config":{"image":42,"services":{}}},
  {"ID":"go-uppercase","state":false,"version":"go-malformed","config":42}, null, "go-malformed-row"
]`
	rows, err := ParseMachineList([]byte(payload))
	if err != nil || len(rows) != 5 {
		t.Fatal("Fly parsing lost entries when optional metadata was malformed")
	}
	if _, err := AssertHomogeneous(rows); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatal("a malformed Machine did not block rolling the full set")
	}
	if target, err := AssertHomogeneous(rows[:2]); err != nil ||
		target.ImageRef != "registry.example.test/go-app@sha256:go-digest" || rows[0].GracePeriod != 3*time.Second ||
		target.MachineVersions[firstID] != "go-v1" || target.MachineVersions[secondID] != "go-v2" {
		t.Fatal("valid machine identity and grace did not survive malformed optional fields")
	}
	t.Run("published", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_ROLLOUT_FLY_NODE_DIR")
		if directory == "" {
			t.Skip("requires the pinned published Fly rollout provider")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", `
import {parseFlyMachineList} from '@molecule/api-deploy-rollout-fly';
const machines=parseFlyMachineList(process.argv[1]);
process.stdout.write(JSON.stringify(machines.map(row=>({
  ID:row.id, State:row.state, Image:row.imageRef??'', Version:row.version??'', Grace:row.gracePeriodMs,
}))));
`, payload)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		type machineFacts struct {
			ID, State, Image, Version string
			Grace                     int64
		}
		var reference []machineFacts
		if err != nil || json.Unmarshal(output, &reference) != nil || len(reference) != len(rows) {
			t.Fatal("the published Fly parser did not read the mixed Machine list")
		}
		for index, row := range rows {
			if got := (machineFacts{row.ID, row.State, row.ImageRef, row.Version, row.GracePeriod.Milliseconds()}); got != reference[index] {
				t.Fatalf("the Go and published Fly parser disagreed on Machine %d", index+1)
			}
		}
	})
}

func TestPublishedFlyAdapterContract(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_ROLLOUT_FLY_NODE_DIR")
	if directory == "" {
		t.Skip("requires the pinned published Fly rollout provider")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedFly, firstID)
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	var expected [][]string
	output, err := command.Output()
	if err != nil || json.Unmarshal(output, &expected) != nil {
		t.Fatal("the published Fly adapter fixture did not complete")
	}
	fixture := &flyFixture{state: "started"}
	provider, err := NewReplacement(ReplacementOptions{
		Options: Options{App: "go-fixture-app", Run: fixture.run},
		Launch: func(context.Context, int) (Machine, error) {
			return Machine{Instance: deployrollout.Instance{ID: firstID}}, nil
		},
		IsServing: func(ctx context.Context, _ Machine) (bool, error) {
			<-ctx.Done()
			return false, ctx.Err()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	instance, err := provider.Create(ctx, 1)
	if err != nil {
		t.Fatal(err)
	}
	if ready, err := provider.WaitReady(ctx, instance, time.Millisecond); ready || err != nil {
		t.Fatal("the readiness timeout did not match the published contract")
	}
	if err := provider.Drain(ctx, instance, 0); err != nil {
		t.Fatal(err)
	}
	if err := provider.Drain(ctx, instance, time.Second); err != nil {
		t.Fatal(err)
	}
	if err := provider.Destroy(ctx, instance); err != nil {
		t.Fatal(err)
	}
	var restored string
	inPlace, err := NewInPlace(InPlaceOptions{
		Options:       Options{App: "go-fixture-app", Run: fixture.run},
		IsServing:     func(_ context.Context, _ string) (bool, error) { return fixture.state == "started", nil },
		Restore:       func(_ context.Context, id string) error { restored = id; return nil },
		RestartBudget: time.Second,
		Poll:          time.Millisecond,
	})
	if err != nil || inPlace.Replace(ctx, instance) != nil {
		t.Fatal("could not restart a Machine parked in the suspended state")
	}
	if ready, err := inPlace.IsServing(ctx, instance); !ready || err != nil || inPlace.Restore(ctx, instance) != nil || restored != instance.ID {
		t.Fatal("the in-place adapter lost the serving probe or rollback callback")
	}
	if !reflect.DeepEqual(fixture.commands, expected) {
		t.Fatal("the Fly CLI operation sequence differed from the published adapter")
	}
}

const publishedFly = `
import assert from 'node:assert/strict';
import { createFlyInstanceProvider, createFlyInPlaceProvider } from '@molecule/api-deploy-rollout-fly';
const [id] = process.argv.slice(1);
const commands = [];
let state = 'started';
const run = async(args) => {
  commands.push(args);
  if (args[1] === 'list') return { stdout: JSON.stringify([{id, state}]), stderr: '', status: 0 };
  if (args[1] === 'stop') state = 'stopped';
  if (args[1] === 'destroy') state = 'destroyed';
  if (args[1] === 'restart') state = 'suspended';
  if (args[1] === 'start') state = 'started';
  return { stdout: '', stderr: '', status: 0 };
};
const provider = createFlyInstanceProvider({
  app: 'go-fixture-app',
  launch: async () => ({ id, state }),
  isServing: async () => new Promise(() => {}),
  run,
});
const machine = await provider.create(1);
assert.equal(await provider.waitReady(machine, 1), false);
await provider.drain(machine, 0);
await provider.drain(machine, 1000);
await provider.destroy(machine);
let restored;
const inPlace=createFlyInPlaceProvider({app:'go-fixture-app',run,restartBudgetMs:1000,pollMs:1,
  isServing:async()=>state==='started',restore:async id=>{restored=id;}});
await inPlace.replace(machine);
assert.equal(await inPlace.isServing(machine),true);
await inPlace.restore(machine);
assert.equal(restored,id);
process.stdout.write(JSON.stringify(commands));
`
