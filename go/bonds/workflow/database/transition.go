package workflowdb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"time"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/workflow"
)

func (p *Provider) Transition(ctx context.Context, id, name string, input map[string]any) (workflow.Instance, error) {
	var overrides map[string]any
	var eventData any
	if input != nil {
		original, err := json.Marshal(input)
		if err != nil {
			return workflow.Instance{}, err
		}
		eventData = string(original)
		if err := json.Unmarshal(original, &overrides); err != nil {
			return workflow.Instance{}, err
		}
	}
	var result workflow.Instance
	err := p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		current, err := p.findInstance(ctx, tx, id, p.pool.ForUpdateClause())
		if err != nil {
			return err
		}
		if current == nil {
			return workflow.ErrInstanceNotFound
		}
		definition, err := p.findWorkflow(ctx, tx, current.WorkflowID)
		if err != nil {
			return err
		}
		if definition == nil {
			return workflow.ErrWorkflowNotFound
		}
		state, ok := definition.States[current.State]
		if !ok {
			return workflow.ErrInvalidState
		}
		transition, ok := state.Transitions[name]
		if !ok || state.Final {
			return workflow.ErrInvalidAction
		}
		target, ok := definition.States[transition.Target]
		if !ok {
			return workflow.ErrInvalidState
		}
		maps.Copy(current.Data, overrides)
		callback := Context{InstanceID: current.ID, WorkflowID: current.WorkflowID, Action: name, FromState: current.State,
			ToState: transition.Target, Data: current.Data, Workflow: *definition, Database: tx}
		if err := p.runHandlers(ctx, &callback, transition, state.OnExit, target.OnEnter); err != nil {
			return err
		}
		if callback.Data == nil {
			callback.Data = map[string]any{}
		}
		now := p.clock().UTC().Truncate(time.Millisecond)
		if !now.After(current.UpdatedAt) {
			now = current.UpdatedAt.UTC().Truncate(time.Millisecond).Add(time.Millisecond)
		}
		if err := p.persistTransition(ctx, tx, current.ID, name, current.State, transition.Target, callback.Data, eventData, now); err != nil {
			return err
		}
		current.State = transition.Target
		current.UpdatedAt = now
		current.Data = callback.Data
		result = *current
		return nil
	})
	if err != nil {
		return workflow.Instance{}, err
	}
	return result, nil
}

func (p *Provider) runHandlers(ctx context.Context, input *Context, transition workflow.TransitionDefinition, onExit, onEnter string) error {
	if transition.Guard != "" {
		guard, ok := p.handlers.GetGuard(transition.Guard)
		if !ok {
			return fmt.Errorf("%w: guard %q", ErrMissingHandler, transition.Guard)
		}
		granted, err := guard(ctx, *input)
		if err != nil {
			return err
		}
		if !granted {
			return &GuardRejectedError{InstanceID: input.InstanceID, Action: input.Action, Guard: transition.Guard}
		}
	}
	var actions []Action
	for _, entry := range []struct {
		name, kind string
		get        func(string) (Action, bool)
	}{
		{onExit, "exit hook", p.handlers.GetHook},
		{transition.Action, "action", p.handlers.GetAction},
		{onEnter, "entry hook", p.handlers.GetHook},
	} {
		if entry.name != "" {
			action, ok := entry.get(entry.name)
			if !ok {
				return fmt.Errorf("%w: %s %q", ErrMissingHandler, entry.kind, entry.name)
			}
			actions = append(actions, action)
		}
	}
	for _, action := range actions {
		if err := action(ctx, input); err != nil {
			return err
		}
	}
	return nil
}

func (p *Provider) persistTransition(ctx context.Context, tx database.Transaction, id, action, from, to string,
	data map[string]any, eventData any, now time.Time,
) error {
	wire, err := json.Marshal(data)
	if err != nil {
		return err
	}
	changed, err := tx.Exec(ctx, `UPDATE `+p.instances+` SET "state" = $1, "data" = $2, "updatedAt" = $3 WHERE "id" = $4`, to, string(wire), now, id)
	if err != nil {
		return err
	}
	if changed != 1 {
		return errors.New("workflow: instance changed while recording the transition")
	}
	eventID, err := uuid.NewRandom()
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO `+p.events+` ("id", "instanceId", "action", "fromState", "toState", "data", "createdAt")
		VALUES ($1, $2, $3, $4, $5, $6, $7)`, eventID.String(), id, action, from, to, eventData, now)
	return err
}
