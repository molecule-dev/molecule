// Package workflow defines persisted state machines and their transition history.
package workflow

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "workflow"

var (
	ErrUnbonded         = errors.New("workflow provider is not configured")
	ErrWorkflowNotFound = errors.New("workflow definition was not found")
	ErrInstanceNotFound = errors.New("workflow instance was not found")
	ErrInvalidState     = errors.New("workflow state is absent from the definition")
	ErrInvalidAction    = errors.New("workflow action is unavailable in the current state")
)

type Definition struct {
	Name         string                     `json:"name"`
	InitialState string                     `json:"initialState"`
	States       map[string]StateDefinition `json:"states"`
}

type StateDefinition struct {
	Transitions map[string]TransitionDefinition `json:"transitions"`
	OnEnter     string                          `json:"onEnter,omitempty"`
	OnExit      string                          `json:"onExit,omitempty"`
	Final       bool                            `json:"final,omitempty"`
}

// MarshalJSON emits an empty transition object for terminal states and drafts
// defined without actions. Other runtimes enumerate that object directly.
func (state StateDefinition) MarshalJSON() ([]byte, error) {
	type fields StateDefinition
	if state.Transitions == nil {
		state.Transitions = map[string]TransitionDefinition{}
	}
	return json.Marshal(fields(state))
}

type TransitionDefinition struct {
	Target string `json:"target"`
	Guard  string `json:"guard,omitempty"`
	Action string `json:"action,omitempty"`
}

type Workflow struct {
	ID string `json:"id"`
	Definition
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type Instance struct {
	ID         string         `json:"id"`
	WorkflowID string         `json:"workflowId"`
	State      string         `json:"state"`
	Data       map[string]any `json:"data"`
	CreatedAt  time.Time      `json:"createdAt"`
	UpdatedAt  time.Time      `json:"updatedAt"`
}

type Event struct {
	ID         string          `json:"id"`
	InstanceID string          `json:"instanceId"`
	Action     string          `json:"action"`
	FromState  string          `json:"fromState"`
	ToState    string          `json:"toState"`
	Data       *map[string]any `json:"data,omitempty"`
	CreatedAt  time.Time       `json:"createdAt"`
}

type Provider interface {
	Name() string
	CreateWorkflow(context.Context, Definition) (Workflow, error)
	GetWorkflow(context.Context, string) (*Workflow, error)
	ListWorkflows(context.Context) ([]Workflow, error)
	StartInstance(context.Context, string, map[string]any) (Instance, error)
	GetInstance(context.Context, string) (*Instance, error)
	Transition(context.Context, string, string, map[string]any) (Instance, error)
	GetState(context.Context, string) (string, error)
	GetHistory(context.Context, string) ([]Event, error)
	GetAvailableActions(context.Context, string) ([]string, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func CreateWorkflow(ctx context.Context, registry *bond.Registry, definition Definition) (Workflow, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Workflow{}, err
	}
	return provider.CreateWorkflow(ctx, definition)
}

func GetWorkflow(ctx context.Context, registry *bond.Registry, id string) (*Workflow, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetWorkflow(ctx, id)
}

func ListWorkflows(ctx context.Context, registry *bond.Registry) ([]Workflow, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.ListWorkflows(ctx)
}

func StartInstance(ctx context.Context, registry *bond.Registry, id string, data map[string]any) (Instance, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Instance{}, err
	}
	return provider.StartInstance(ctx, id, data)
}

func GetInstance(ctx context.Context, registry *bond.Registry, id string) (*Instance, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetInstance(ctx, id)
}

func Transition(ctx context.Context, registry *bond.Registry, id, action string, data map[string]any) (Instance, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Instance{}, err
	}
	return provider.Transition(ctx, id, action, data)
}

func GetState(ctx context.Context, registry *bond.Registry, id string) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.GetState(ctx, id)
}

func GetHistory(ctx context.Context, registry *bond.Registry, id string) ([]Event, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetHistory(ctx, id)
}

func GetAvailableActions(ctx context.Context, registry *bond.Registry, id string) ([]string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetAvailableActions(ctx, id)
}
