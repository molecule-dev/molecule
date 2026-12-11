package workflowengine

import "encoding/json"

type document struct {
	Trigger      string            `json:"trigger"`
	TriggerInput map[string]any    `json:"triggerInput,omitempty"`
	Steps        []json.RawMessage `json:"steps"`
}

func (workflow *Definition) UnmarshalJSON(data []byte) error {
	var input document
	if len(data) > maxPayload || readJSON(data, &input) != nil || input.Steps == nil || len(input.Steps) > maxSteps || input.Trigger == "" {
		return ErrDefinition
	}
	steps := make([]Step, 0, len(input.Steps))
	for _, raw := range input.Steps {
		var discriminator struct {
			Type StepType `json:"type"`
		}
		if json.Unmarshal(raw, &discriminator) != nil {
			return ErrDefinition
		}
		var step Step
		switch discriminator.Type {
		case ConditionType:
			step = &Condition{}
		case ActionType:
			step = &Action{}
		case DelayType:
			step = &Delay{}
		case HTTPType:
			step = &HTTP{}
		case AIPromptType:
			step = &AIPrompt{}
		default:
			return ErrDefinition
		}
		if readJSON(raw, step) != nil {
			return ErrDefinition
		}
		steps = append(steps, step)
	}
	*workflow = Definition{Trigger: input.Trigger, TriggerInput: input.TriggerInput, Steps: steps}
	return nil
}

func (workflow Definition) MarshalJSON() ([]byte, error) {
	if workflow.Trigger == "" || len(workflow.Steps) > maxSteps {
		return nil, ErrDefinition
	}
	result := document{Trigger: workflow.Trigger, TriggerInput: workflow.TriggerInput, Steps: make([]json.RawMessage, 0, len(workflow.Steps))}
	for _, step := range workflow.Steps {
		kind := kindOf(step)
		if kind == "" {
			return nil, ErrDefinition
		}
		raw, err := json.Marshal(step)
		if err != nil {
			return nil, ErrDefinition
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			return nil, ErrDefinition
		}
		fields["type"] = json.RawMessage(`"` + string(kind) + `"`)
		raw, err = json.Marshal(fields)
		if err != nil {
			return nil, ErrDefinition
		}
		result.Steps = append(result.Steps, raw)
	}
	data, err := json.Marshal(result)
	if err != nil || len(data) > maxPayload {
		return nil, ErrDefinition
	}
	return data, nil
}
