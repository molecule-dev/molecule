package mockserver

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// MaxMockDelay bounds simulated response delays.
const MaxMockDelay = 60 * time.Second

// ParseState resolves the named fixture state, using success for an unknown name.
func ParseState(raw string) State {
	switch name := stateName(raw); name {
	case Empty:
		return State{Name: Empty}
	case Error:
		return State{Name: Error, StatusCode: http.StatusInternalServerError}
	case Unauthorized:
		return State{Name: Unauthorized, StatusCode: http.StatusUnauthorized}
	default:
		return State{Name: Success}
	}
}

func stateName(raw string) StateName {
	return StateName(strings.ToLower(strings.TrimFunc(raw, validation.JavaScriptWhitespace)))
}

// ResponseStatus returns the HTTP status for a configured state and method.
func ResponseStatus(state State, method string) int {
	if state.StatusCode != 0 {
		return state.StatusCode
	}
	switch state.Name {
	case Error:
		return http.StatusInternalServerError
	case Unauthorized:
		return http.StatusUnauthorized
	case Success, "":
		switch method {
		case http.MethodPost:
			return http.StatusCreated
		case http.MethodDelete:
			return http.StatusNoContent
		}
	}
	return http.StatusOK
}

// ResponseBody builds the JSON body associated with a fixture and response state.
func ResponseBody(state State, method string, fixture Fixture) (json.RawMessage, error) {
	bodies, err := encodeFixtureResponses(fixture)
	if err != nil {
		return nil, err
	}
	return bodies.selectBody(state, method), nil
}

type fixtureResponses struct{ success, empty, failure []byte }

func encodeFixtureResponses(fixture Fixture) (fixtureResponses, error) {
	success, err := json.Marshal(fixture.Success)
	if err != nil {
		return fixtureResponses{}, err
	}
	empty, err := json.Marshal(fixture.Empty)
	if err != nil {
		return fixtureResponses{}, err
	}
	message := fixture.Error
	if message == "" {
		message = "Internal server error"
	}
	failure, _ := json.Marshal(map[string]string{"error": message})
	return fixtureResponses{success, empty, failure}, nil
}

func (b fixtureResponses) selectBody(state State, method string) []byte {
	switch state.Name {
	case Error:
		return b.failure
	case Unauthorized:
		return []byte(`{"error":"Unauthorized"}`)
	case Empty:
		return b.empty
	case Success, "":
		if method == http.MethodDelete {
			return nil
		}
	}
	return b.success
}

// ApplyDelay waits for the bounded fixture delay or request cancellation.
func ApplyDelay(ctx context.Context, state State) error {
	if err := ctx.Err(); err != nil || state.Delay <= 0 {
		return err
	}
	timer := time.NewTimer(min(state.Delay, MaxMockDelay))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
