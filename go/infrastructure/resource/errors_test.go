package resource_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
)

type expectedResourceFailure struct{}

func (expectedResourceFailure) Error() string    { return "Public message." }
func (expectedResourceFailure) StatusCode() int  { return 503 }
func (expectedResourceFailure) ErrorKey() string { return "config.notConfigured" }

type upstreamFailure struct{}

func (upstreamFailure) Error() string   { return "go-private-upstream-detail" }
func (upstreamFailure) StatusCode() int { return 403 }

func TestStructuredResourceTaggedErrors(t *testing.T) {
	fallback := resource.ErrorFallback{Status: 422, Message: "Could not update.", ErrorKey: "resource.error.unableToUpdate"}
	for _, tc := range []struct {
		err    error
		status int
		body   string
	}{
		{fmt.Errorf("private wrapper: %w", expectedResourceFailure{}), 503, `{"error":"Public message.","errorKey":"config.notConfigured"}`},
		{upstreamFailure{}, 422, `{"error":"Could not update.","errorKey":"resource.error.unableToUpdate"}`},
	} {
		response := resource.RespondError(t.Context(), nil, tc.err, fallback)
		body, err := json.Marshal(response.Body)
		if err != nil || response.StatusCode != tc.status || string(body) != tc.body {
			t.Fatal("the structured error boundary did not return the selected public error")
		}
	}
	response := resource.RespondError(t.Context(), nil, errors.New("go-private-internal-detail"), resource.ErrorFallback{})
	content, err := json.Marshal(response.Body)
	if err != nil || response.StatusCode != 500 || !strings.Contains(string(content), `"errorKey":"resource.error.unknownError"`) {
		t.Fatal("the error boundary did not apply the default public fallback")
	}
}

func TestStructuredResourceBaseSchema(t *testing.T) {
	const id = "8b97c884-376c-4f9c-843d-1aa9a9fe36f3"
	row := database.Record{"id": id, "createdAt": "2026-01-07T09:30:00.640Z", "updatedAt": "2026-01-07T09:30:10.640Z", "label": "go-unrelated"}
	props, issues := resource.ValidateBaseProps(row)
	if len(issues) != 0 || props.ID != id || props.CreatedAt != row["createdAt"] || props.UpdatedAt != row["updatedAt"] {
		t.Fatal("the base schema did not retain the typed fields")
	}
	row["id"], row["createdAt"], row["updatedAt"] = "go-invalid", "2026-01-07T09:30:00.640+01:00", "2026-01-07T09:30:10,640Z"
	props, issues = resource.ValidateBaseProps(row)
	if props != (resource.BaseProps{}) || len(issues) != 3 || issues[0].Field != "id" || issues[1].Field != "createdAt" || issues[2].Field != "updatedAt" {
		t.Fatal("the base schema did not report each invalid wire field")
	}
	row = database.Record{"id": 123, "createdAt": nil, "updatedAt": "2026-01-07T9:30:10Z"}
	_, issues = resource.ValidateBaseProps(row)
	if len(issues) != 3 || issues[0].Code != "invalid_type" || issues[1].Code != "invalid_type" || issues[2].Code != "invalid_format" {
		t.Fatal("the base schema accepted an invalid wire type or an unpadded UTC hour")
	}
}
