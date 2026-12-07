package validation_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/molecule-dev/molecule/go/middleware/validation"
	properties "github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestValidationMiddleware(t *testing.T) {
	route := validation.Handler(func(r *http.Request) (validation.Page, []properties.Issue) {
		return validation.ParsePage(r.URL.Query())
	}, validation.Options{}, func(w http.ResponseWriter, r *http.Request, page validation.Page) {
		w.WriteHeader(http.StatusAccepted)
	})
	for path, status := range map[string]int{"/?page=2&perPage=2": 202, "/?page=0&perPage=120&order=invalid": 400} {
		result := httptest.NewRecorder()
		route.ServeHTTP(result, httptest.NewRequest("GET", path, nil))
		if result.Code != status {
			t.Fatalf("status %d, want %d", result.Code, status)
		}
		if status == 400 {
			var event struct {
				Errors []properties.Issue `json:"errors"`
			}
			if err := json.Unmarshal(result.Body.Bytes(), &event); err != nil || len(event.Errors) != 3 {
				t.Fatal("validation response lost field-level details")
			}
		}
	}
	page, issues := validation.ParsePage(url.Values{})
	got := validation.Paginated([]string{"go-record"}, 21, page)
	if len(issues) != 0 || got.Pagination.TotalPages != 2 || !got.Pagination.HasMore {
		t.Fatal("default pagination and metadata are inconsistent")
	}
}

func TestResourceValidation(t *testing.T) {
	if !properties.IsUUID("0f8fad5b-d9cb-469f-a165-70867728950e") || properties.IsUUID("not-uuid") {
		t.Fatal("UUID compatibility failed")
	}
	if !properties.IsEmail("go-user@example.test", true) || properties.IsEmail("go user@example.test", false) {
		t.Fatal("email syntax compatibility failed")
	}
	schema := properties.Schema[string](func(input any) (string, []properties.Issue) {
		value, ok := input.(string)
		if !ok {
			return "", []properties.Issue{{Field: "title", Message: "Expected a string", Code: "invalid_type"}}
		}
		return value, nil
	})
	if _, err := properties.Resource("Bookmark", schema, 3); err == nil || err.Error() != "Bookmark.title: Expected a string" {
		t.Fatal("resource validation did not prefix the field")
	}
	if result, errors := properties.SafeParse(schema, "go-good"); result != "go-good" || len(errors) != 0 {
		t.Fatal("typed schema did not return valid input")
	}
}
