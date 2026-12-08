package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/review"
)

func TestSQLiteReviewsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-reviews.sqlite"))
	if err != nil {
		t.Fatal("SQLite review fixture could not open")
	}
	reviewHTTP(t, pool)
}

func TestPostgreSQLReviewsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL review fixture could not open")
	}
	reviewHTTP(t, pool)
}

func reviewHTTP(t *testing.T, pool database.Pool) {
	const entries = "/api/go-listing/go-public/reviews"
	const private = "/api/go-listing/go-private/reviews"
	const direct = "/api/reviews/"
	var allowed string
	policies := map[string]resource.AccessPolicy{"go-listing": func(_ context.Context, _ database.DataStore, request resource.AccessRequest) (bool, error) {
		switch request.ResourceID {
		case "go-public":
			return true, nil
		case "go-private":
			return request.ViewerID != "" && request.ViewerID == allowed, nil
		default:
			return false, nil
		}
	}}
	f := newResourceFixture(t, Config{Database: pool, ResourceAccess: policies, Resources: []Resource{ResourceUser, ResourceReview}})
	owner, ownerID := f.signup("go-review-owner")
	other, otherID := f.signup("go-review-other")
	voter, _ := f.signup("go-review-voter")
	allowed = ownerID
	const valid = `{"rating":4.0,"title":"Go title","body":"Go review body","helpful":41,"userId":"go-spoof"}`
	f.call(401, "POST", entries, "", valid)
	f.call(404, "POST", private, other, valid)
	f.call(404, "GET", "/api/go-unknown/go-public/reviews", owner, "")
	for _, fixture := range []struct{ body, message string }{
		{`{"rating":7,"title":"","body":null}`, "rating: Too big: expected number to be <=5, title: Too small: expected string to have >=1 characters, body: Invalid input: expected string, received null"},
		{`{"rating":4,"title":null,"body":"Go invalid"}`, "title: Invalid input: expected string, received null"},
		{`[]`, ": Invalid input: expected object, received array"},
	} {
		response := f.call(400, "POST", entries, owner, fixture.body)
		var output struct {
			Error    string `json:"error"`
			ErrorKey string `json:"errorKey"`
		}
		if json.Unmarshal(response.Body.Bytes(), &output) != nil || output.ErrorKey != "review.error.validationFailed" || output.Error != fixture.message {
			t.Fatal("review validation did not preserve its TypeScript diagnostics and error key")
		}
	}
	read := func(body []byte) review.Review {
		t.Helper()
		var result review.Review
		if json.Unmarshal(body, &result) != nil || !isID(result.ID) || result.CreatedAt == "" || result.UpdatedAt == "" {
			t.Fatal("review response did not contain valid identity and timestamps")
		}
		return result
	}
	r := read(f.call(201, "POST", entries, owner, valid).Body.Bytes())
	if r.Rating != 4 || r.Helpful != 0 || r.ResourceType != "go-listing" || r.ResourceID != "go-public" || r.UserID != ownerID {
		t.Fatal("creation trusted a client-supplied owner or count")
	}
	duplicate := f.call(500, "POST", entries, owner, valid)
	if !strings.Contains(duplicate.Body.String(), "review.error.createFailed") {
		t.Fatal("duplicate response did not use the published error key")
	}
	fullTitle := strings.Repeat("🙂", 200)
	r2 := read(f.call(201, "POST", entries, other, `{"rating":2,"title":"`+fullTitle+`","body":"Go second review"}`).Body.Bytes())
	if r2.UserID != otherID || r2.Title != fullTitle {
		t.Fatal("second reviewer lost the owner scope or maximum-length Unicode title")
	}
	hidden := read(f.call(201, "POST", private, owner, valid).Body.Bytes())
	f.call(404, "GET", private, other, "")
	f.call(404, "GET", direct+hidden.ID, "", "")
	f.call(404, "POST", direct+hidden.ID+"/helpful", other, "")
	f.call(404, "PUT", direct+r.ID, other, `{"rating":3}`)
	f.call(404, "DELETE", direct+r.ID, other, "")
	f.call(400, "PUT", direct+r.ID, owner, `{"rating":null}`)
	changed := read(f.call(200, "PUT", direct+r.ID, owner, `{"rating":5,"title":"Go changed","resourceId":"go-private","helpful":999}`).Body.Bytes())
	if changed.Rating != 5 || changed.Title != "Go changed" || changed.Body != r.Body || changed.ResourceID != "go-public" ||
		changed.Helpful != 0 || changed.UserID != ownerID || changed.CreatedAt != r.CreatedAt {
		t.Fatal("owner patch allowed unrelated field changes or erased an omitted field")
	}
	var page review.Page
	if json.Unmarshal(f.call(200, "GET", entries+"?sortBy=rating&sortDirection=asc&limit=1&offset=0", "", "").Body.Bytes(), &page) != nil ||
		page.Total != 2 || page.Limit != 1 || page.Offset != 0 || len(page.Data) != 1 || page.Data[0].ID != r2.ID {
		t.Fatal("review listing lost sort, pagination, or resource ownership")
	}
	var ratings review.Rating
	if json.Unmarshal(f.call(200, "GET", entries+"/rating", "", "").Body.Bytes(), &ratings) != nil ||
		ratings.Average != 3.5 || ratings.Count != 2 || len(ratings.Distribution) != 5 ||
		ratings.Distribution[2] != 1 || ratings.Distribution[5] != 1 || ratings.Distribution[1] != 0 {
		t.Fatal("star distribution or rounded average is incorrect")
	}
	var calls sync.WaitGroup
	for i := range 12 {
		token := []string{owner, other, voter}[i%3]
		calls.Go(func() {
			req := httptest.NewRequest(http.MethodPost, direct+r.ID+"/helpful", nil)
			req.Header.Set("Authorization", "Bearer "+token)
			recorder := httptest.NewRecorder()
			f.runtime.ServeHTTP(recorder, req)
			if recorder.Code != http.StatusNoContent {
				t.Errorf("helpful vote failed with HTTP %d", recorder.Code)
			}
		})
	}
	calls.Wait()
	actual := read(f.call(200, "GET", direct+r.ID, "", "").Body.Bytes())
	if actual.Helpful != 3 {
		t.Fatal("concurrent votes lost or repeated a distinct reviewer")
	}
	f.call(204, "POST", direct+uuid.New()+"/helpful", voter, "")
	f.call(204, "DELETE", direct+r.ID, owner, "")
	f.call(404, "GET", direct+r.ID, "", "")
	rows, err := pool.Query(t.Context(), `SELECT "reviewId" FROM "review_helpful" WHERE "reviewId" = $1`, r.ID)
	if err != nil || len(rows.Values) != 0 {
		t.Fatal("deleted review retained helpful votes")
	}
}
