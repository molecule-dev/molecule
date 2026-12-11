package validation_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/middleware/validation"
	properties "github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestTypeScriptValidationRequestContract(t *testing.T) {
	const id = "00000000-0000-7000-a000-000000000000"
	body := properties.Schema[string](func(value any) (string, []properties.Issue) {
		if fields, ok := value.(map[string]any); ok {
			if title, ok := fields["title"].(string); ok && title != "" {
				return title, nil
			}
		}
		return "", []properties.Issue{{Field: "title", Message: "Expected a title", Code: "invalid_type"}}
	})
	router := chi.NewRouter()
	router.Use(httpmiddleware.BodyParser)
	input := validation.Request(validation.Body(body), validation.Params(validation.ParseIDParams), validation.Query(validation.ParsePage))
	router.Post("/go-records/{id}", validation.Handler(input, validation.Options{}, func(w http.ResponseWriter, _ *http.Request, values validation.RequestValues[string, string, validation.Page]) {
		httpmiddleware.WriteJSON(w, 200, validation.Success(map[string]any{"title": values.Body, "id": values.Params,
			"page": values.Query.Page, "perPage": values.Query.PerPage, "order": values.Query.Order}))
	}))
	for _, fixture := range []struct {
		path, body string
		status     int
		response   string
	}{
		{"/go-records/" + id + "?page=1e2&perPage=0x20", `{"title":"go-title"}`, 200,
			`{"data":{"title":"go-title","id":"` + id + `","page":100,"perPage":32,"order":"desc"}}`},
		{"/go-records/bad?page=0", `{}`, 400,
			`{"error":"Validation failed","errors":[{"field":"title","message":"Expected a title","code":"invalid_type"}]}`},
		{"/go-records/bad?page=0", `{"title":"go-title"}`, 400,
			`{"error":"Validation failed","errors":[{"field":"id","message":"Invalid UUID","code":"invalid_format"}]}`},
		{"/go-records/" + id + "?page=0&perPage=120&order=sideways", `{"title":"go-title"}`, 400,
			`{"error":"Validation failed","errors":[{"field":"page","message":"Too small: expected number to be >0","code":"too_small"},{"field":"perPage","message":"Too big: expected number to be <=100","code":"too_big"},{"field":"order","message":"Invalid option: expected one of \"asc\"|\"desc\"","code":"invalid_value"}]}`},
	} {
		request := httptest.NewRequest("POST", fixture.path, strings.NewReader(fixture.body))
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		var got, want any
		if response.Code != fixture.status || json.Unmarshal(response.Body.Bytes(), &got) != nil ||
			json.Unmarshal([]byte(fixture.response), &want) != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("unexpected validation status or response for %s: %d %s", fixture.path, response.Code, response.Body)
		}
	}
	for _, code := range []struct{ value, expected string }{
		{"two", "Invalid input: expected number, received NaN"}, {"2.5", "Invalid input: expected int, received number"},
		{"Infinity", "Invalid input: expected number, received Infinity"},
		{"9007199254740992", "Too big: expected int to be <=9007199254740991"},
	} {
		_, issues := validation.ParsePage(url.Values{"page": {code.value}})
		if len(issues) != 1 || issues[0].Message != code.expected {
			t.Fatalf("numeric issue changed for %q", code.value)
		}
	}
	_, issues := validation.ParsePage(url.Values{"page": {"2", "3"}, "sort": {"a", "b"}, "q": {"x", "y"}})
	if len(issues) != 3 || issues[0].Field != "page" || issues[1].Field != "sort" || issues[2].Field != "q" {
		t.Fatal("repeated query values lost their scoped validation errors")
	}
	if page, issues := validation.ParsePagination(url.Values{"q": {"x", "y"}}); len(issues) != 0 || page.Search != "" {
		t.Fatal("the pagination-only schema accepted or validated an unknown search parameter")
	}
	wire, err := json.Marshal(validation.Error("go-error", []validation.FieldError{}))
	if err != nil || string(wire) != `{"error":"go-error","errors":[]}` {
		t.Fatal("explicit empty error list was omitted")
	}
	statusOverride := validation.Handler(validation.Query(validation.ParsePage), validation.Options{Status: 422, Body: func(issues []properties.Issue) any {
		return map[string]string{"go-reason": issues[0].Code}
	}}, func(http.ResponseWriter, *http.Request, validation.Page) { t.Fatal("invalid input reached handler") })
	response := httptest.NewRecorder()
	statusOverride.ServeHTTP(response, httptest.NewRequest("GET", "/?page=0", nil))
	if response.Code != 422 || response.Body.String() != `{"go-reason":"too_small"}` {
		t.Fatal("validation override lost its supplied status or envelope")
	}
}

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
