package workflowdb

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/workflow"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const (
	guardCategory  = "workflow-guard"
	actionCategory = "workflow-action"
	hookCategory   = "workflow-hook"
)

var (
	ErrGuardRejected  = errors.New("workflow: transition rejected by guard")
	ErrMissingHandler = errors.New("workflow: transition handler is not registered")
)

type GuardRejectedError struct {
	InstanceID string
	Action     string
	Guard      string
}

func (*GuardRejectedError) Error() string { return ErrGuardRejected.Error() }
func (*GuardRejectedError) Unwrap() error { return ErrGuardRejected }

type Context struct {
	InstanceID string
	WorkflowID string
	Action     string
	FromState  string
	ToState    string
	Data       map[string]any
	Workflow   workflow.Workflow
	// Database is valid for the duration of the callback. It shares the
	// transaction that saves the instance and its history. Use it for related
	// writes or to enqueue an outbox record for delivery after commit.
	Database database.Executor
}

type Guard func(context.Context, Context) (bool, error)
type Action func(context.Context, *Context) error

// Handlers is an application-scoped registry. The zero value is ready to use.
type Handlers struct{ registry bond.Registry }

func (h *Handlers) RegisterGuard(name string, guard Guard) error {
	return bond.ReplaceNamed(&h.registry, guardCategory, name, guard)
}

func (h *Handlers) RegisterAction(name string, action Action) error {
	return bond.ReplaceNamed(&h.registry, actionCategory, name, action)
}

func (h *Handlers) RegisterHook(name string, action Action) error {
	return bond.ReplaceNamed(&h.registry, hookCategory, name, action)
}

func (h *Handlers) GetGuard(name string) (Guard, bool) {
	return bond.GetNamed[Guard](&h.registry, guardCategory, name)
}

func (h *Handlers) GetAction(name string) (Action, bool) {
	return bond.GetNamed[Action](&h.registry, actionCategory, name)
}

func (h *Handlers) GetHook(name string) (Action, bool) {
	return bond.GetNamed[Action](&h.registry, hookCategory, name)
}

func (h *Handlers) HasGuard(name string) bool {
	_, found := h.GetGuard(name)
	return found
}

func (h *Handlers) HasAction(name string) bool {
	_, found := h.GetAction(name)
	return found
}

func (h *Handlers) HasHook(name string) bool {
	_, found := h.GetHook(name)
	return found
}

func (h *Handlers) Clear() {
	h.registry.Clear(guardCategory)
	h.registry.Clear(actionCategory)
	h.registry.Clear(hookCategory)
}
