package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/grade"
)

var gradeSchema = []string{
	`CREATE TABLE IF NOT EXISTS "grades" (
		"id" UUID PRIMARY KEY NOT NULL, "enrollmentId" UUID NOT NULL, "assignmentId" UUID NOT NULL,
		"userId" UUID NOT NULL, "courseId" UUID NOT NULL, "scorePoints" DOUBLE PRECISION NOT NULL,
		"maxPoints" DOUBLE PRECISION NOT NULL CHECK ("maxPoints" > 0), "letter" VARCHAR(8), "comment" TEXT,
		"postedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("enrollmentId","assignmentId"),
		CHECK ("scorePoints" >= 0 AND "scorePoints" <= "maxPoints")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_grades_userId" ON "grades" ("userId")`,
	`CREATE INDEX IF NOT EXISTS "idx_grades_courseId" ON "grades" ("courseId")`,
	`CREATE INDEX IF NOT EXISTS "idx_grades_assignmentId" ON "grades" ("assignmentId")`,
	`CREATE TABLE IF NOT EXISTS "` + grade.LockTable + `" ("slot" INTEGER PRIMARY KEY NOT NULL)`,
	resourceLockSeed(grade.LockTable),
}

func (h handlers) mountGrades(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized")
		})
	}
	manage := func(next func(http.ResponseWriter, *http.Request, *grade.Editor)) http.HandlerFunc {
		return require(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			editor, err := h.grades.ForVerifiedSession(viewer.Claims).Editor(r.Context(), viewer.UserID)
			if err != nil {
				httpmiddleware.WriteError(w, http.StatusForbidden, "grade.error.forbidden", "Admin access required to manage grades")
				return
			}
			next(w, r, editor)
		})
	}
	r.Post("/grades", manage(h.createGrade))
	r.Get("/grades", require(h.listGrades))
	r.Get("/grades/{id}", require(h.readGrade))
	r.Patch("/grades/{id}", manage(h.updateGrade))
	r.Delete("/grades/{id}", manage(h.deleteGrade))
	r.Get("/enrollments/{enrollmentId}/grade-average", require(h.gradeAverage))
	r.Get("/users/{userId}/gpa", require(h.gradeGPA))
	r.Get("/users/{userId}/transcript", require(h.gradeTranscript))
}

func (h handlers) createGrade(w http.ResponseWriter, r *http.Request, editor *grade.Editor) {
	var input grade.Create
	if !parseGrade(w, r, &input) {
		return
	}
	result, err := editor.Create(r.Context(), input)
	gradeResponse(w, http.StatusCreated, result, err, "createFailed", "Failed to post grade")
}

func (h handlers) listGrades(w http.ResponseWriter, r *http.Request, viewer identity) {
	query := r.URL.Query()
	page, _ := decimalPrefix(query.Get("page"))
	perPage, _ := decimalPrefix(query.Get("perPage"))
	input := grade.Query{Page: page, PerPage: perPage, EnrollmentID: query.Get("enrollmentId"),
		UserID: query.Get("userId"), CourseID: query.Get("courseId"), AssignmentID: query.Get("assignmentId")}
	result, err := h.grades.ForVerifiedSession(viewer.Claims).List(r.Context(), viewer.UserID, input)
	gradeResponse(w, http.StatusOK, result, err, "listFailed", "Failed to list grades")
}

func (h handlers) readGrade(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.grades.ForVerifiedSession(viewer.Claims).Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	gradeResponse(w, http.StatusOK, result, err, "readFailed", "Failed to read grade")
}

func (h handlers) updateGrade(w http.ResponseWriter, r *http.Request, editor *grade.Editor) {
	var input grade.Update
	if !parseGrade(w, r, &input) {
		return
	}
	result, err := editor.Update(r.Context(), chi.URLParam(r, "id"), input)
	gradeResponse(w, http.StatusOK, result, err, "updateFailed", "Failed to update grade")
}

func (h handlers) deleteGrade(w http.ResponseWriter, r *http.Request, editor *grade.Editor) {
	err := editor.Delete(r.Context(), chi.URLParam(r, "id"))
	gradeResponse(w, http.StatusNoContent, nil, err, "deleteFailed", "Failed to delete grade")
}

func requestedGradeScale(r *http.Request) *grade.Scale {
	if r.URL.Query().Get("scale") == "raw" {
		return nil
	}
	scale := grade.DefaultScale()
	return &scale
}

func (h handlers) gradeAverage(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.grades.ForVerifiedSession(viewer.Claims).CourseAverage(r.Context(), viewer.UserID, chi.URLParam(r, "enrollmentId"), requestedGradeScale(r))
	gradeResponse(w, http.StatusOK, result, err, "courseAverageFailed", "Failed to compute course average")
}

func (h handlers) gradeGPA(w http.ResponseWriter, r *http.Request, viewer identity) {
	scale := grade.DefaultScale()
	result, err := h.grades.ForVerifiedSession(viewer.Claims).GPA(r.Context(), viewer.UserID, chi.URLParam(r, "userId"), &scale)
	gradeResponse(w, http.StatusOK, result, err, "gpaFailed", "Failed to compute GPA")
}

func (h handlers) gradeTranscript(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.grades.ForVerifiedSession(viewer.Claims).Transcript(r.Context(), viewer.UserID, chi.URLParam(r, "userId"), requestedGradeScale(r))
	gradeResponse(w, http.StatusOK, result, err, "transcriptFailed", "Failed to build transcript")
}

func parseGrade(w http.ResponseWriter, r *http.Request, input any) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return false
	}
	if err := json.Unmarshal(raw, input); err != nil {
		var field *json.UnmarshalTypeError
		public := grade.ErrInput
		if errors.As(err, &field) {
			switch field.Field {
			case "scorePoints", "maxPoints":
				public = grade.ErrNumeric
			case "enrollmentId", "assignmentId", "userId", "courseId":
				public = grade.ErrReferences
			}
		}
		gradeResponse(w, 0, nil, public, "", "")
		return false
	}
	return true
}

func gradeResponse(w http.ResponseWriter, status int, value any, err error, key, message string) {
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, grade.ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "grade.error.forbidden", "Access denied")
	case errors.Is(err, grade.ErrNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "grade.error.notFound", "Grade not found")
	case errors.Is(err, grade.ErrNoGrades):
		httpmiddleware.WriteError(w, http.StatusNotFound, "grade.error.noGrades", "No grades found")
	case errors.Is(err, grade.ErrReferences):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "grade.error.foreignKeysRequired", "enrollmentId, assignmentId, userId, and courseId are required")
	case errors.Is(err, grade.ErrNumeric):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "grade.error.scoreNumeric", "scorePoints and maxPoints must be numbers")
	case errors.Is(err, grade.ErrMaximum):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "grade.error.maxPointsPositive", "maxPoints must be greater than zero")
	case errors.Is(err, grade.ErrScore):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "grade.error.scoreOutOfRange", "scorePoints must be between 0 and maxPoints")
	case errors.Is(err, grade.ErrInput):
		httpmiddleware.WriteError(w, http.StatusBadRequest, "grade.error.invalidInput", "Invalid grade fields")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "grade.error."+key, message)
	}
}
