package workflowdb

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/workflow"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteWorkflow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "go-workflow.sqlite")
	verifyWorkflow(t, func(ctx context.Context) (database.Pool, error) { return sqlite.Open(ctx, path) })
}

func TestPostgreSQLWorkflow(t *testing.T) {
	url := dbtest.PostgreSQLURL(t)
	verifyWorkflow(t, func(ctx context.Context) (database.Pool, error) { return postgresql.Open(ctx, url) })
}

func TestWorkflowHandlerRegistration(t *testing.T) {
	var registry, other Handlers
	const key = "go-shared-handler-name"
	if registry.HasGuard(key) || registry.HasAction(key) || registry.HasHook(key) {
		t.Fatal("a new handler registry resolved an absent key")
	}
	guard := func(context.Context, Context) (bool, error) { return true, nil }
	action := func(context.Context, *Context) error { return nil }
	if registry.RegisterGuard(key, guard) != nil || registry.RegisterAction(key, action) != nil || registry.RegisterHook(key, action) != nil {
		t.Fatal("a name could not be independently registered for each handler category")
	}
	if !registry.HasGuard(key) || !registry.HasAction(key) || !registry.HasHook(key) || other.HasGuard(key) {
		t.Fatal("handler presence was not confined to the configured registry")
	}
	denied := func(context.Context, Context) (bool, error) { return false, nil }
	if err := registry.RegisterGuard(key, denied); err != nil {
		t.Fatal(err)
	}
	replacement, found := registry.GetGuard(key)
	if !found {
		t.Fatal("re-registering a guard discarded its key")
	}
	if allowed, err := replacement(t.Context(), Context{}); err != nil || allowed {
		t.Fatal("re-registering a guard kept its previous predicate")
	}
	if err := registry.RegisterHook(key, nil); err == nil || !registry.HasHook(key) {
		t.Fatal("an invalid hook replaced the working registration")
	}
	registry.Clear()
	if registry.HasGuard(key) || registry.HasAction(key) || registry.HasHook(key) {
		t.Fatal("clearing a registry retained a handler")
	}
}

func verifyWorkflow(t *testing.T, open func(context.Context) (database.Pool, error)) {
	t.Helper()
	ctx := t.Context()
	pool, err := open(ctx)
	if err != nil {
		t.Fatal("fixture could not open the workflow database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	otherPool, err := open(ctx)
	if err != nil {
		t.Fatal("fixture could not open the independent workflow database pool")
	}
	t.Cleanup(func() { _ = otherPool.Close() })
	const legacyID = "ad490af8-d0c0-473d-8cfd-188c816b7040"
	if _, err := pool.Exec(ctx, `CREATE TABLE "go_workflows" (
		"id" UUID PRIMARY KEY, "name" TEXT NOT NULL, "initialState" TEXT NOT NULL, "states" JSONB NOT NULL,
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO "go_workflows" ("id", "name", "initialState", "states") VALUES ($1,$2,$3,$4)`,
		legacyID, "go-older-workflow", "go-terminal", `{"go-terminal":{"transitions":null,"final":true,"extra":"go-preserved"}}`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `CREATE TABLE "go_handler_effects" ("instance" TEXT NOT NULL, "step" TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, time.December, 7, 23, 30, 0, 0, time.UTC)
	handlers := new(Handlers)
	makeProvider := func(bond database.Pool) *Provider {
		provider, err := Open(ctx, Config{Pool: bond, TablePrefix: "go_", Handlers: handlers, Clock: func() time.Time { return now }})
		if err != nil {
			t.Fatal(err)
		}
		return provider
	}
	active, other := makeProvider(pool), makeProvider(otherPool)
	registry := new(bond.Registry)
	if _, err := workflow.GetProvider(registry); !errors.Is(err, workflow.ErrUnbonded) {
		t.Fatal("an unbonded workflow provider did not fail closed")
	}
	if err := workflow.SetProvider(registry, active); err != nil || !workflow.HasProvider(registry) || active.Name() != "database" {
		t.Fatal("workflow provider did not register")
	}
	if legacy, err := workflow.GetWorkflow(ctx, registry, legacyID); err != nil || legacy == nil || !legacy.States["go-terminal"].Final ||
		legacy.States["go-terminal"].Transitions == nil {
		t.Fatalf("the original SQL definition was not readable with a normalized transition map: %v", err)
	}
	legacyRow, err := pool.Query(ctx, `SELECT CAST("states" AS TEXT) FROM "go_workflows" WHERE "id"=$1`, legacyID)
	if err != nil || len(legacyRow.Values) != 1 || !strings.Contains(legacyRow.Values[0][0].(string), `"go-preserved"`) {
		t.Fatal("workflow migration removed another state property")
	}
	definition := workflow.Definition{Name: "go-approval", InitialState: "go-open", States: map[string]workflow.StateDefinition{
		"go-open": {OnExit: "go-exit-hook", Transitions: map[string]workflow.TransitionDefinition{
			"go-complete": {Target: "go-complete", Guard: "go-review", Action: "go-record"},
			"go-reopen":   {Target: "go-open"},
		}},
		"go-complete": {OnEnter: "go-enter-hook", Final: true, Transitions: map[string]workflow.TransitionDefinition{}},
	}}
	created, err := workflow.CreateWorkflow(ctx, registry, definition)
	if err != nil || created.ID == "" || !created.CreatedAt.Equal(now) {
		t.Fatalf("valid workflow was not stored: %v", err)
	}
	if definitions, err := workflow.ListWorkflows(ctx, registry); err != nil || len(definitions) != 2 {
		t.Fatal("workflow listing lost legacy or newly created states")
	}
	invalid := workflow.Definition{Name: "go-invalid", InitialState: "go-undefined", States: definition.States}
	if _, err := workflow.CreateWorkflow(ctx, registry, invalid); !errors.Is(err, workflow.ErrInvalidState) {
		t.Fatal("workflow with an unavailable initial state was accepted")
	}
	instance, err := workflow.StartInstance(ctx, registry, created.ID, map[string]any{"owner": "go-owner"})
	if err != nil || instance.State != "go-open" || instance.WorkflowID != created.ID {
		t.Fatalf("instance did not start in the configured state: %v", err)
	}
	if actions, err := workflow.GetAvailableActions(ctx, registry, instance.ID); err != nil || !slices.Equal(actions, []string{"go-complete", "go-reopen"}) {
		t.Fatal("draft state did not expose its actions")
	}
	var callbackRuns atomic.Int64
	writeEffect := func(ctx context.Context, transition *Context, name string) error {
		_, err := transition.Database.Exec(ctx, `INSERT INTO "go_handler_effects" ("instance", "step") VALUES ($1, $2)`, transition.InstanceID, name)
		return err
	}
	mustHandler := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	mustHandler(handlers.RegisterGuard("go-review", func(_ context.Context, input Context) (bool, error) {
		return input.Data["approved"] == true, nil
	}))
	mustHandler(handlers.RegisterHook("go-exit-hook", func(ctx context.Context, transition *Context) error {
		callbackRuns.Add(1)
		transition.Data["steps"] = []string{"go-exit"}
		return writeEffect(ctx, transition, "go-exit")
	}))
	mustHandler(handlers.RegisterAction("go-record", func(ctx context.Context, transition *Context) error {
		transition.Data["steps"] = append(transition.Data["steps"].([]string), "go-action")
		return writeEffect(ctx, transition, "go-action")
	}))
	patch := map[string]any{"approved": true}
	if _, err := workflow.Transition(ctx, registry, instance.ID, "go-complete", nil); !errors.Is(err, ErrGuardRejected) || callbackRuns.Load() != 0 {
		t.Fatal("guard rejection did not prevent transition and hooks")
	}
	if _, err := workflow.Transition(ctx, registry, instance.ID, "go-complete", patch); !errors.Is(err, ErrMissingHandler) || callbackRuns.Load() != 0 {
		t.Fatal("missing enter hook allowed a partial run")
	}
	rollback := errors.New("go-retry-hook")
	mustHandler(handlers.RegisterHook("go-enter-hook", func(context.Context, *Context) error { return rollback }))
	if _, err := workflow.Transition(ctx, registry, instance.ID, "go-complete", patch); !errors.Is(err, rollback) {
		t.Fatal("handler failure was not returned to its caller")
	}
	assertSideEffects(t, pool, 0)
	if value, err := workflow.GetState(ctx, registry, instance.ID); err != nil || value != "go-open" {
		t.Fatal("failed handler committed the new state")
	}
	if events, err := workflow.GetHistory(ctx, registry, instance.ID); err != nil || len(events) != 0 {
		t.Fatal("rejected or rolled-back transition appended an event")
	}
	entered := make(chan struct{}, 1)
	allowCommit := make(chan struct{})
	mustHandler(handlers.RegisterHook("go-enter-hook", func(ctx context.Context, transition *Context) error {
		entered <- struct{}{}
		<-allowCommit
		transition.Data["steps"] = append(transition.Data["steps"].([]string), "go-enter")
		return writeEffect(ctx, transition, "go-enter")
	}))
	results := make(chan error, 2)
	var workers sync.WaitGroup
	for _, provider := range []*Provider{active, other} {
		workers.Go(func() {
			result, err := provider.Transition(ctx, instance.ID, "go-complete", patch)
			if err == nil && (result.State != "go-complete" || result.Data["owner"] != "go-owner" || result.Data["approved"] != true ||
				!slices.Equal(result.Data["steps"].([]string), []string{"go-exit", "go-action", "go-enter"})) {
				err = errors.New("go-success-transition lost merged data or hook order")
			}
			results <- err
		})
	}
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		close(allowCommit)
		workers.Wait()
		t.Fatal("neither writer entered the workflow action")
	}
	close(allowCommit)
	workers.Wait()
	close(results)
	successes, blocked := 0, 0
	for err := range results {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, workflow.ErrInvalidAction):
			blocked++
		default:
			t.Fatalf("concurrent transition failed unexpectedly: %v", err)
		}
	}
	if successes != 1 || blocked != 1 || callbackRuns.Load() != 2 {
		t.Fatal("concurrent transition ran a second set of hooks")
	}
	assertSideEffects(t, pool, 3)
	persisted, err := workflow.GetInstance(ctx, registry, instance.ID)
	if err != nil || persisted == nil || persisted.State != "go-complete" || !persisted.UpdatedAt.After(persisted.CreatedAt) {
		t.Fatal("final instance was missing or nonmonotonic")
	}
	if history, err := workflow.GetHistory(ctx, registry, instance.ID); err != nil || len(history) != 1 || history[0].Data == nil ||
		len(*history[0].Data) != 1 || (*history[0].Data)["approved"] != true || history[0].FromState != "go-open" || history[0].ToState != "go-complete" {
		t.Fatalf("transition history did not retain the original event data: %+v %v", history, err)
	}
	if actions, err := workflow.GetAvailableActions(ctx, registry, instance.ID); err != nil || len(actions) != 0 {
		t.Fatal("terminal state exposed an outgoing action")
	}
	verifyWorkflowWriterDefaults(t, pool)
}

func verifyWorkflowWriterDefaults(t *testing.T, pool database.Pool) {
	t.Helper()
	ctx := t.Context()
	provider, err := Open(ctx, Config{Pool: pool, TablePrefix: "go_shared_", Clock: func() time.Time { return time.Now().Add(time.Second) }})
	if err != nil {
		t.Fatal("could not migrate the isolated shared workflow tables")
	}
	definitionID, instanceID, eventID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	// The TypeScript PostgreSQL store supplies IDs but relies on timestamp defaults.
	if _, err := pool.Exec(ctx, `INSERT INTO "go_shared_workflows" ("id", "name", "initialState", "states") VALUES ($1,$2,$3,$4)`,
		definitionID, "go-shared-workflow", "go-open", `{"go-open":{"transitions":{"go-refresh":{"target":"go-open"}}}}`); err != nil {
		t.Fatal("a TypeScript-shaped definition write did not receive timestamp defaults")
	}
	if _, err := pool.Exec(ctx, `INSERT INTO "go_shared_workflow_instances" ("id", "workflowId", "state") VALUES ($1,$2,$3)`,
		instanceID, definitionID, "go-open"); err != nil {
		t.Fatal("a shared instance write did not receive data and timestamp defaults")
	}
	if _, err := pool.Exec(ctx, `INSERT INTO "go_shared_workflow_events" ("id", "instanceId", "action", "fromState", "toState") VALUES ($1,$2,$3,$4,$4)`,
		eventID, instanceID, "go-native", "go-open"); err != nil {
		t.Fatal("a TypeScript-shaped history write did not receive a creation timestamp")
	}
	instance, err := provider.GetInstance(ctx, instanceID)
	if err != nil || instance == nil || instance.Data == nil || len(instance.Data) != 0 || instance.CreatedAt.IsZero() || instance.UpdatedAt.IsZero() {
		t.Fatal("Go could not read the shared workflow instance")
	}
	if _, err := provider.Transition(ctx, instanceID, "go-refresh", map[string]any{"go": true}); err != nil {
		t.Fatal("Go could not transition the shared instance")
	}
	history, err := provider.GetHistory(ctx, instanceID)
	if err != nil || len(history) != 2 || history[0].ID != eventID || history[0].Data != nil || history[1].Data == nil || (*history[1].Data)["go"] != true {
		t.Fatal("the Go event did not follow the shared SQL history")
	}
}

func assertSideEffects(t *testing.T, pool database.Pool, expected int64) {
	t.Helper()
	rows, err := pool.Query(t.Context(), `SELECT COUNT(*) FROM "go_handler_effects"`)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != expected {
		t.Fatalf("handler writes did not share the workflow transaction, expected %d: %+v %v", expected, rows.Values, err)
	}
}
