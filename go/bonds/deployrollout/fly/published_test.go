package fly

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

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
	if !reflect.DeepEqual(fixture.commands, expected) {
		t.Fatal("the Fly CLI operation sequence differed from the published adapter")
	}
}

const publishedFly = `
import assert from 'node:assert/strict';
import { createFlyInstanceProvider } from '@molecule/api-deploy-rollout-fly';
const [id] = process.argv.slice(1);
const commands = [];
let state = 'started';
const provider = createFlyInstanceProvider({
  app: 'go-fixture-app',
  launch: async () => ({ id, state }),
  isServing: async () => new Promise(() => {}),
  async run(args) {
    commands.push(args);
    if (args[1] === 'list') return { stdout: JSON.stringify([{id, state}]), stderr: '', status: 0 };
    if (args[1] === 'stop') state = 'stopped';
    if (args[1] === 'destroy') state = 'destroyed';
    return { stdout: '', stderr: '', status: 0 };
  },
});
const machine = await provider.create(1);
assert.equal(await provider.waitReady(machine, 1), false);
await provider.drain(machine, 0);
await provider.drain(machine, 1000);
await provider.destroy(machine);
process.stdout.write(JSON.stringify(commands));
`
