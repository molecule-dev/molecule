package workflowdb

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/workflow"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPublishedTypeScriptWorkflowBidirectionalLive(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_WORKFLOW_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript workflow provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	ctx, dsn := t.Context(), dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(ctx, dsn)
	if err != nil {
		t.Fatal("could not open the isolated workflow database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	handlers := new(Handlers)
	if err := handlers.RegisterAction("go-native-step", func(_ context.Context, state *Context) error {
		state.Data["nativeAction"] = true
		return nil
	}); err != nil {
		t.Fatal("could not register the Go transition action")
	}
	provider, err := Open(ctx, Config{Pool: pool, Handlers: handlers})
	if err != nil {
		t.Fatal("could not migrate the isolated workflow database")
	}
	definition, err := provider.CreateWorkflow(ctx, workflow.Definition{
		Name: "go-cross-runtime", InitialState: "go-draft",
		States: map[string]workflow.StateDefinition{
			"go-draft": {Transitions: map[string]workflow.TransitionDefinition{
				"go-submit": {Target: "go-review", Action: "go-native-step"},
			}},
			"go-review": {Transitions: map[string]workflow.TransitionDefinition{
				"go-approve": {Target: "go-final", Guard: "go-reference-guard", Action: "go-reference-action"},
			}},
			"go-final": {Final: true},
		},
	})
	if err != nil {
		t.Fatal("could not create the Go workflow fixture")
	}
	instance, err := provider.StartInstance(ctx, definition.ID, map[string]any{"createdInGo": true})
	if err != nil {
		t.Fatal("could not start the Go workflow fixture")
	}
	if _, err := provider.Transition(ctx, instance.ID, "go-submit", map[string]any{"source": "go-submit"}); err != nil {
		t.Fatal("could not submit the Go workflow fixture")
	}
	const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, instance] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(dir,'node_modules','@molecule',name,'dist','index.js')));
const {setPool, setStore} = await load('api-database');
const {createPool, createStore} = await load('api-database-postgresql');
const {provider, registerGuard, registerAction} = await load('api-workflow-database');
const pool = createPool({connectionString: process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
try {
  assert.deepEqual(await provider.getAvailableActions(instance), ['go-approve']);
  registerGuard('go-reference-guard', state => state.data.nativeAction === true && state.data.approved === true);
  registerAction('go-reference-action', state => {state.data.referenceAction = true;});
  await assert.rejects(provider.transition(instance,'go-approve',{approved:false}));
  assert.equal(await provider.getState(instance), 'go-review');
  const current = await provider.transition(instance,'go-approve',{approved:true,source:'go-approve'});
  assert.equal(current.state, 'go-final');
  assert.equal(current.data.referenceAction, true);
  assert.deepEqual(await provider.getAvailableActions(instance), []);
  const history = await provider.getHistory(instance);
  assert.deepEqual(history.map(event => event.action),['go-submit','go-approve']);
  assert.deepEqual(history[0].data,{source:'go-submit'});
  const created = await provider.createWorkflow({name:'go-reference-created',initialState:'go-ready',
    states:{'go-ready':{transitions:{}}}});
  process.stdout.write(JSON.stringify({definition:created.id}));
} finally { await pool.end(); }
`
	controlled, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	command := exec.CommandContext(controlled, "node", "--input-type=module", "--eval", program, reference, instance.ID)
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatalf("published TypeScript workflow contract failed: %v", err)
	}
	var referenceResult struct{ Definition string }
	if json.Unmarshal(output, &referenceResult) != nil || referenceResult.Definition == "" {
		t.Fatal("published TypeScript workflow did not return its scoped definition identifier")
	}
	loaded, err := provider.GetWorkflow(ctx, referenceResult.Definition)
	if err != nil || loaded == nil || loaded.Name != "go-reference-created" || loaded.InitialState != "go-ready" {
		t.Fatal("Go did not load the definition created by the TypeScript provider")
	}
	current, err := provider.GetInstance(ctx, instance.ID)
	if err != nil || current == nil || current.State != "go-final" || current.Data["createdInGo"] != true ||
		current.Data["nativeAction"] != true || current.Data["referenceAction"] != true {
		t.Fatal("Go did not read the state and action data written by both runtimes")
	}
	history, err := provider.GetHistory(ctx, instance.ID)
	if err != nil || len(history) != 2 || !slices.Equal([]string{history[0].Action, history[1].Action}, []string{"go-submit", "go-approve"}) ||
		history[1].Data == nil || (*history[1].Data)["approved"] != true {
		t.Fatal("Go did not read the committed TypeScript event or rejected transition changed history")
	}
}
