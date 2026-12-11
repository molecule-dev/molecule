// Package workflowdb persists workflow definitions, instances and events in SQL.
package workflowdb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/workflow"
)

type transactionalPool interface {
	database.Pool
	database.RowLockSQL
	WithinTransaction(context.Context, func(context.Context, database.Transaction) error) error
}

type Config struct {
	Pool        database.Pool
	TablePrefix string
	Handlers    *Handlers
	Clock       func() time.Time
}

type Provider struct {
	pool        transactionalPool
	definitions string
	instances   string
	events      string
	handlers    *Handlers
	clock       func() time.Time
}

var _ workflow.Provider = (*Provider)(nil)

var sqlName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,62}$`)

const definitionFields = `CAST("id" AS TEXT), "name", "initialState", CAST("states" AS TEXT), "createdAt", "updatedAt"`
const instanceFields = `CAST("id" AS TEXT), CAST("workflowId" AS TEXT), "state", CAST("data" AS TEXT), "createdAt", "updatedAt"`
const eventFields = `CAST("id" AS TEXT), CAST("instanceId" AS TEXT), "action", "fromState", "toState", CAST("data" AS TEXT), "createdAt"`

func Open(ctx context.Context, cfg Config) (*Provider, error) {
	pool, ok := cfg.Pool.(transactionalPool)
	if !ok {
		return nil, errors.New("workflow: a transactional database pool with write locking is required")
	}
	for _, name := range []string{"workflows", "workflow_instances", "workflow_events", "workflow_events_instance_created"} {
		if !sqlName.MatchString(cfg.TablePrefix + name) {
			return nil, errors.New("workflow: invalid SQL table prefix")
		}
	}
	if cfg.Handlers == nil {
		cfg.Handlers = new(Handlers)
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	p := &Provider{pool: pool, definitions: quote(cfg.TablePrefix + "workflows"), instances: quote(cfg.TablePrefix + "workflow_instances"),
		events: quote(cfg.TablePrefix + "workflow_events"), handlers: cfg.Handlers, clock: cfg.Clock}
	if err := p.migrate(ctx, quote(cfg.TablePrefix+"workflow_events_instance_created")); err != nil {
		return nil, err
	}
	return p, nil
}

func quote(name string) string { return `"` + name + `"` }

func (p *Provider) migrate(ctx context.Context, historyIndex string) error {
	return p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		for _, statement := range []string{
			`CREATE TABLE IF NOT EXISTS ` + p.definitions + ` (
				"id" UUID PRIMARY KEY NOT NULL, "name" TEXT NOT NULL, "initialState" TEXT NOT NULL,
				"states" JSONB NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
				"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
			)`,
			`CREATE TABLE IF NOT EXISTS ` + p.instances + ` (
				"id" UUID PRIMARY KEY NOT NULL, "workflowId" UUID NOT NULL REFERENCES ` + p.definitions + `("id") ON DELETE CASCADE,
				"state" TEXT NOT NULL, "data" JSONB NOT NULL DEFAULT '{}', "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
				"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
			)`,
			`CREATE TABLE IF NOT EXISTS ` + p.events + ` (
				"id" UUID PRIMARY KEY NOT NULL, "instanceId" UUID NOT NULL REFERENCES ` + p.instances + `("id") ON DELETE CASCADE,
				"action" TEXT NOT NULL, "fromState" TEXT NOT NULL, "toState" TEXT NOT NULL, "data" JSONB,
				"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
			)`,
			`CREATE INDEX IF NOT EXISTS ` + historyIndex + ` ON ` + p.events + ` ("instanceId", "createdAt")`,
		} {
			if _, err := tx.Exec(ctx, statement); err != nil {
				return err
			}
		}
		return p.normalizeStoredTransitions(ctx, tx)
	})
}

// Earlier Go releases persisted an absent transition map as null. Normalize
// those rows without replacing other state properties or changing timestamps.
func (p *Provider) normalizeStoredTransitions(ctx context.Context, tx database.Transaction) error {
	rows, err := tx.Query(ctx, `SELECT CAST("id" AS TEXT), CAST("states" AS TEXT) FROM `+p.definitions+`
		WHERE CAST("states" AS TEXT) LIKE '%"transitions":null%' OR CAST("states" AS TEXT) LIKE '%"transitions": null%'`+p.pool.ForUpdateClause())
	if err != nil {
		return err
	}
	for _, row := range rows.Values {
		id, idOK := row[0].(string)
		text, textOK := row[1].(string)
		if !idOK || !textOK {
			return errors.New("workflow: invalid stored definition row")
		}
		var states map[string]map[string]json.RawMessage
		if err := json.Unmarshal([]byte(text), &states); err != nil {
			// Keep malformed definitions untouched for the provider's normal read validation.
			continue
		}
		changed := false
		for _, state := range states {
			if string(state["transitions"]) == "null" {
				state["transitions"] = json.RawMessage(`{}`)
				changed = true
			}
		}
		if !changed {
			continue
		}
		content, err := json.Marshal(states)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE `+p.definitions+` SET "states"=$1 WHERE "id"=$2`, string(content), id); err != nil {
			return err
		}
	}
	return nil
}

func (p *Provider) Name() string { return "database" }

func validKey(name string) bool {
	return name != "" && len(name) <= 255 && name == strings.TrimSpace(name)
}

func validateDefinition(def workflow.Definition) error {
	if !validKey(def.Name) || !validKey(def.InitialState) {
		return errors.New("workflow: name and initial state are required")
	}
	if _, ok := def.States[def.InitialState]; !ok {
		return workflow.ErrInvalidState
	}
	for name, state := range def.States {
		if !validKey(name) || state.Final && len(state.Transitions) > 0 {
			return errors.New("workflow: invalid state definition")
		}
		for action, transition := range state.Transitions {
			if !validKey(action) {
				return workflow.ErrInvalidAction
			}
			if _, ok := def.States[transition.Target]; !ok {
				return workflow.ErrInvalidState
			}
		}
	}
	return nil
}

func (p *Provider) CreateWorkflow(ctx context.Context, definition workflow.Definition) (workflow.Workflow, error) {
	if err := validateDefinition(definition); err != nil {
		return workflow.Workflow{}, err
	}
	states, err := json.Marshal(definition.States)
	if err != nil {
		return workflow.Workflow{}, err
	}
	id, err := uuid.NewRandom()
	if err != nil {
		return workflow.Workflow{}, err
	}
	now := p.clock().UTC().Truncate(time.Millisecond)
	_, err = p.pool.Exec(ctx, `INSERT INTO `+p.definitions+` ("id", "name", "initialState", "states", "createdAt", "updatedAt")
		VALUES ($1, $2, $3, $4, $5, $5)`, id.String(), definition.Name, definition.InitialState, string(states), now)
	if err != nil {
		return workflow.Workflow{}, err
	}
	return workflow.Workflow{ID: id.String(), Definition: definition, CreatedAt: now, UpdatedAt: now}, nil
}

func (p *Provider) GetWorkflow(ctx context.Context, id string) (*workflow.Workflow, error) {
	return p.findWorkflow(ctx, p.pool, id)
}

func (p *Provider) findWorkflow(ctx context.Context, executor database.Executor, id string) (*workflow.Workflow, error) {
	id, ok := normalizedID(id)
	if !ok {
		return nil, nil
	}
	rows, err := executor.Query(ctx, `SELECT `+definitionFields+` FROM `+p.definitions+` WHERE "id" = $1`, id)
	if err != nil || len(rows.Values) == 0 {
		return nil, err
	}
	result, err := scanWorkflow(rows.Values[0])
	return &result, err
}

func (p *Provider) ListWorkflows(ctx context.Context) ([]workflow.Workflow, error) {
	created := database.TimestampExpression(p.pool, `"createdAt"`)
	rows, err := p.pool.Query(ctx, `SELECT `+definitionFields+` FROM `+p.definitions+` ORDER BY `+created+` DESC, "id"`)
	if err != nil {
		return nil, err
	}
	result := make([]workflow.Workflow, 0, len(rows.Values))
	for _, row := range rows.Values {
		definition, err := scanWorkflow(row)
		if err != nil {
			return nil, err
		}
		result = append(result, definition)
	}
	return result, nil
}

func (p *Provider) StartInstance(ctx context.Context, id string, input map[string]any) (workflow.Instance, error) {
	definition, err := p.GetWorkflow(ctx, id)
	if err != nil {
		return workflow.Instance{}, err
	}
	if definition == nil {
		return workflow.Instance{}, workflow.ErrWorkflowNotFound
	}
	if _, ok := definition.States[definition.InitialState]; !ok {
		return workflow.Instance{}, workflow.ErrInvalidState
	}
	if input == nil {
		input = map[string]any{}
	}
	data, err := json.Marshal(input)
	if err != nil {
		return workflow.Instance{}, err
	}
	instanceID, err := uuid.NewRandom()
	if err != nil {
		return workflow.Instance{}, err
	}
	now := p.clock().UTC().Truncate(time.Millisecond)
	_, err = p.pool.Exec(ctx, `INSERT INTO `+p.instances+` ("id", "workflowId", "state", "data", "createdAt", "updatedAt")
		VALUES ($1, $2, $3, $4, $5, $5)`, instanceID.String(), definition.ID, definition.InitialState, string(data), now)
	if err != nil {
		return workflow.Instance{}, err
	}
	return workflow.Instance{ID: instanceID.String(), WorkflowID: definition.ID, State: definition.InitialState, Data: input, CreatedAt: now, UpdatedAt: now}, nil
}

func (p *Provider) GetInstance(ctx context.Context, id string) (*workflow.Instance, error) {
	return p.findInstance(ctx, p.pool, id, "")
}

func (p *Provider) findInstance(ctx context.Context, executor database.Executor, id, lockClause string) (*workflow.Instance, error) {
	id, ok := normalizedID(id)
	if !ok {
		return nil, nil
	}
	rows, err := executor.Query(ctx, `SELECT `+instanceFields+` FROM `+p.instances+` WHERE "id" = $1`+lockClause, id)
	if err != nil || len(rows.Values) == 0 {
		return nil, err
	}
	result, err := scanInstance(rows.Values[0])
	return &result, err
}

func (p *Provider) GetState(ctx context.Context, id string) (string, error) {
	instance, err := p.GetInstance(ctx, id)
	if err != nil {
		return "", err
	}
	if instance == nil {
		return "", workflow.ErrInstanceNotFound
	}
	return instance.State, nil
}

func (p *Provider) GetHistory(ctx context.Context, id string) ([]workflow.Event, error) {
	result := []workflow.Event{}
	id, ok := normalizedID(id)
	if !ok {
		return result, nil
	}
	created := database.TimestampExpression(p.pool, `"createdAt"`)
	rows, err := p.pool.Query(ctx, `SELECT `+eventFields+` FROM `+p.events+` WHERE "instanceId" = $1 ORDER BY `+created+`, "id"`, id)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		item, err := scanEvent(row)
		if err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, nil
}

func (p *Provider) GetAvailableActions(ctx context.Context, id string) ([]string, error) {
	instance, err := p.GetInstance(ctx, id)
	if err != nil {
		return nil, err
	}
	if instance == nil {
		return nil, workflow.ErrInstanceNotFound
	}
	definition, err := p.GetWorkflow(ctx, instance.WorkflowID)
	if err != nil {
		return nil, err
	}
	if definition == nil {
		return nil, workflow.ErrWorkflowNotFound
	}
	state := definition.States[instance.State]
	actions := make([]string, 0, len(state.Transitions))
	if !state.Final {
		for action := range state.Transitions {
			actions = append(actions, action)
		}
		slices.Sort(actions)
	}
	return actions, nil
}

func normalizedID(raw string) (string, bool) {
	id, err := uuid.Parse(raw)
	return id.String(), err == nil
}

func scanWorkflow(row []any) (workflow.Workflow, error) {
	var states map[string]workflow.StateDefinition
	if err := json.Unmarshal([]byte(fmt.Sprint(row[3])), &states); err != nil {
		return workflow.Workflow{}, errors.New("workflow: invalid persisted definition states")
	}
	created, updated, err := timestamps(row[4], row[5])
	if err != nil {
		return workflow.Workflow{}, err
	}
	return workflow.Workflow{ID: fmt.Sprint(row[0]), CreatedAt: created, UpdatedAt: updated,
		Definition: workflow.Definition{Name: fmt.Sprint(row[1]), InitialState: fmt.Sprint(row[2]), States: states}}, nil
}

func scanInstance(row []any) (workflow.Instance, error) {
	var data map[string]any
	if err := json.Unmarshal([]byte(fmt.Sprint(row[3])), &data); err != nil {
		return workflow.Instance{}, errors.New("workflow: invalid persisted instance data")
	}
	if data == nil {
		data = map[string]any{}
	}
	created, updated, err := timestamps(row[4], row[5])
	if err != nil {
		return workflow.Instance{}, err
	}
	return workflow.Instance{ID: fmt.Sprint(row[0]), WorkflowID: fmt.Sprint(row[1]), State: fmt.Sprint(row[2]), Data: data, CreatedAt: created, UpdatedAt: updated}, nil
}

func scanEvent(row []any) (workflow.Event, error) {
	created, err := parseTimestamp(row[6])
	if err != nil {
		return workflow.Event{}, err
	}
	item := workflow.Event{ID: fmt.Sprint(row[0]), InstanceID: fmt.Sprint(row[1]), Action: fmt.Sprint(row[2]), FromState: fmt.Sprint(row[3]), ToState: fmt.Sprint(row[4]), CreatedAt: created}
	if row[5] != nil {
		var data map[string]any
		if err := json.Unmarshal([]byte(fmt.Sprint(row[5])), &data); err == nil && data != nil {
			item.Data = &data
		}
	}
	return item, nil
}

func timestamps(start, end any) (time.Time, time.Time, error) {
	created, err := parseTimestamp(start)
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	updated, err := parseTimestamp(end)
	return created, updated, err
}

func parseTimestamp(value any) (time.Time, error) {
	switch item := value.(type) {
	case time.Time:
		return item.UTC(), nil
	case string:
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05.999999999-07:00", "2006-01-02 15:04:05.999999999"} {
			if parsed, err := time.Parse(layout, item); err == nil {
				return parsed.UTC(), nil
			}
		}
	}
	return time.Time{}, errors.New("workflow: invalid persisted timestamp")
}
