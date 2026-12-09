package app

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/grade"
)

func TestSQLiteGradeHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-grades.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite grade fixture")
	}
	gradeHTTP(t, pool)
}

func TestPostgreSQLGradeHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL grade fixture")
	}
	gradeHTTP(t, pool)
}

func gradeHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/grades"
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceGrade}})
	admin, adminID := f.signup("go-grade-instructor")
	student, studentID := f.signup("go-grade-student")
	foreign, foreignID := f.signup("go-grade-foreign")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-grade-manager",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "grade"}}})
	if err != nil || access.Assign(t.Context(), "user:"+adminID, role.Name, "") != nil {
		t.Fatal("grade policy could not be assigned")
	}
	checkError := func(response *httptest.ResponseRecorder, key string) {
		t.Helper()
		var failure httpmiddleware.ErrorBody
		if json.Unmarshal(response.Body.Bytes(), &failure) != nil || failure.Error == "" || failure.ErrorKey != key {
			t.Fatalf("grade error did not include %s", key)
		}
	}
	read := func(response *httptest.ResponseRecorder) grade.Grade {
		t.Helper()
		var result grade.Grade
		if json.Unmarshal(response.Body.Bytes(), &result) != nil || !isID(result.ID) || result.PostedAt == "" ||
			result.CreatedAt == "" || result.UpdatedAt == "" {
			t.Fatal("grade did not return its wire identity and date fields")
		}
		return result
	}
	create := func(userID, enrollment, courseID string, score, maximum float64, rest string) string {
		return fmt.Sprintf(`{"userId":%q,"enrollmentId":%q,"courseId":%q,"assignmentId":%q,"scorePoints":%g,"maxPoints":%g%s}`,
			userID, enrollment, courseID, randomID(), score, maximum, rest)
	}
	courseA, courseB, enrollmentA, enrollmentB := randomID(), randomID(), randomID(), randomID()
	payload := create(studentID, enrollmentA, courseA, 90, 100, `,"comment":"Go notes","scale":{"name":"Go custom","rungs":[`+
		`{"letter":"L","minPercent":0,"gpaPoints":0},{"letter":"H","minPercent":90,"gpaPoints":4}]}`)
	checkError(f.call(401, "GET", root, "", ""), "resource.error.unauthorized")
	checkError(f.call(403, "POST", root, student, payload), "grade.error.forbidden")
	checkError(f.call(400, "POST", root, admin, "{}"), "grade.error.foreignKeysRequired")
	checkError(f.call(400, "POST", root, admin, strings.Replace(payload, `"scorePoints":90`, `"scorePoints":"90"`, 1)), "grade.error.scoreNumeric")
	checkError(f.call(400, "POST", root, admin, create(studentID, enrollmentA, courseA, 1, 0, "")), "grade.error.maxPointsPositive")
	checkError(f.call(400, "POST", root, admin, create(studentID, enrollmentA, courseA, 101, 100, "")), "grade.error.scoreOutOfRange")
	first := read(f.call(201, "POST", root, admin, payload))
	second := read(f.call(201, "POST", root, admin, create(studentID, enrollmentA, courseA, 20, 50, "")))
	read(f.call(201, "POST", root, admin, create(studentID, enrollmentB, courseB, 94, 100, "")))
	foreignGrade := read(f.call(201, "POST", root, admin, create(foreignID, randomID(), courseA, 30, 100, `,"comment":"go-private-result"`)))
	if first.UserID != studentID || first.CourseID != courseA || first.Letter == nil || *first.Letter != "H" ||
		first.Comment == nil || second.Letter != nil || second.ScorePoints != 20 {
		t.Fatal("post grade lost denormalized keys, custom threshold or default null letter")
	}
	tokens, err := jwt.GetProvider(f.runtime.Registry())
	if err != nil {
		t.Fatal(err)
	}
	session, err := tokens.Verify(foreign, time.Now())
	if err != nil {
		t.Fatal("the grade fixture session could not be verified")
	}
	for _, claims := range []jwt.AuthorizationClaims{
		{IsAdmin: true},
		{Role: "admin"},
		{Roles: []string{"admin"}},
		{Permissions: []string{"admin"}},
		{Permissions: []string{grade.AdminPermission}},
	} {
		session.Authorization = &claims
		signed, err := tokens.Sign(session)
		if err != nil {
			t.Fatal(err)
		}
		f.call(200, "GET", root+"/"+first.ID, signed, "")
		temporary := read(f.call(201, "POST", root, signed, create(studentID, enrollmentA, courseA, 50, 100, "")))
		f.call(204, "DELETE", root+"/"+temporary.ID, signed, "")
	}
	session.Authorization = &jwt.AuthorizationClaims{Permissions: []string{"status:manage"}}
	unrelated, err := tokens.Sign(session)
	if err != nil {
		t.Fatal(err)
	}
	checkError(f.call(403, "GET", root+"/"+first.ID, unrelated, ""), "grade.error.forbidden")
	checkError(f.call(403, "POST", root, foreign, payload), "grade.error.forbidden")
	checkError(f.call(400, "POST", root, admin, create(foreignID, enrollmentA, courseA, 20, 100, "")), "grade.error.foreignKeysRequired")
	path := root + "/" + first.ID
	f.call(200, "GET", path, student, "")
	f.call(200, "GET", path, admin, "")
	f.call(200, "GET", "/api/users/me", student, "")
	checkError(f.call(403, "GET", path, foreign, ""), "grade.error.forbidden")
	checkError(f.call(403, "GET", root+"/"+foreignGrade.ID, student, ""), "grade.error.forbidden")
	checkError(f.call(403, "PATCH", path, student, `{"scorePoints":100}`), "grade.error.forbidden")
	checkError(f.call(403, "DELETE", path, student, ""), "grade.error.forbidden")
	var page grade.Page
	if json.Unmarshal(f.call(200, "GET", root+"?userId="+foreignID+"&courseId="+courseA+"&page=1&perPage=2", student, "").Body.Bytes(), &page) != nil ||
		len(page.Data) != 2 || page.Page != 1 || page.PerPage != 2 || page.Data[0].UserID != studentID || page.Data[1].UserID != studentID {
		t.Fatal("student supplied filter crossed owner scope or lost pagination")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?userId="+foreignID, admin, "").Body.Bytes(), &page) != nil ||
		len(page.Data) != 1 || page.Data[0].ID != foreignGrade.ID {
		t.Fatal("admin could not inspect the designated student")
	}
	averagePath := "/api/enrollments/" + enrollmentA + "/grade-average"
	checkError(f.call(403, "GET", averagePath, foreign, ""), "grade.error.forbidden")
	var average grade.Average
	if json.Unmarshal(f.call(200, "GET", averagePath, student, "").Body.Bytes(), &average) != nil || average.Percent == nil ||
		math.Abs(*average.Percent-110.0/150*100) > 1e-10 || average.Letter == nil || *average.Letter != "C" ||
		average.GradeCount != 2 || average.EarnedPoints != 110 || average.PossiblePoints != 150 {
		t.Fatal("course average was not weighted by possible assignment points")
	}
	if json.Unmarshal(f.call(200, "GET", averagePath+"?scale=raw", admin, "").Body.Bytes(), &average) != nil || average.Letter != nil {
		t.Fatal("raw grade average did not suppress letter mapping")
	}
	gpaPath := "/api/users/" + studentID + "/gpa"
	transcriptPath := "/api/users/" + studentID + "/transcript"
	checkError(f.call(403, "GET", gpaPath, foreign, ""), "grade.error.forbidden")
	checkError(f.call(403, "GET", transcriptPath, foreign, ""), "grade.error.forbidden")
	var gpa grade.GPA
	if json.Unmarshal(f.call(200, "GET", gpaPath, student, "").Body.Bytes(), &gpa) != nil || gpa.Value != 3 || gpa.CourseCount != 2 {
		t.Fatal("GPA did not weight each graded course equally")
	}
	var transcript grade.Transcript
	if json.Unmarshal(f.call(200, "GET", transcriptPath+"?scale=raw", admin, "").Body.Bytes(), &transcript) != nil ||
		transcript.GPA != nil || len(transcript.Lines) != 2 || transcript.Lines[0].EnrollmentID != enrollmentA || transcript.Lines[1].Letter != nil {
		t.Fatal("raw transcript changed enrollment references, order or scale handling")
	}
	raceRequests := func(method, target, first, second string) (int, int) {
		codes := make(chan int, 2)
		gate := make(chan struct{})
		attempt := func(body string) {
			<-gate
			request := httptest.NewRequest(method, target, strings.NewReader(body))
			request.Header.Set("Authorization", "Bearer "+admin)
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			f.runtime.ServeHTTP(response, request)
			codes <- response.Code
		}
		go attempt(first)
		go attempt(second)
		close(gate)
		return <-codes, <-codes
	}
	left, right := raceRequests(http.MethodPatch, path, `{"scorePoints":80}`, `{"maxPoints":120,"comment":null,"userId":"go-forged"}`)
	if left != 200 || right != 200 {
		t.Fatalf("concurrent grade patch returned %d and %d", left, right)
	}
	edited := read(f.call(200, "GET", path, student, ""))
	if edited.UserID != studentID || edited.Comment != nil || edited.ScorePoints != 80 || edited.MaxPoints != 120 ||
		edited.PostedAt != first.PostedAt || edited.Letter == nil || *edited.Letter != "H" {
		t.Fatal("partial grade updates lost points or altered immutable fields")
	}
	if err := access.Revoke(t.Context(), "user:"+adminID, role.Name, ""); err != nil {
		t.Fatal("could not revoke grade permissions")
	}
	checkError(f.call(403, "DELETE", path, admin, ""), "grade.error.forbidden")
	if err := access.Assign(t.Context(), "user:"+adminID, role.Name, ""); err != nil {
		t.Fatal("could not restore grade permissions")
	}
	f.call(204, "DELETE", path, admin, "")
	checkError(f.call(404, "GET", path, student, ""), "grade.error.notFound")
	checkError(f.call(404, "GET", "/api/users/"+randomID()+"/transcript", admin, ""), "grade.error.noGrades")
	newEnrollment := randomID()
	left, right = raceRequests(http.MethodPost, root, create(studentID, newEnrollment, courseB, 50, 100, ""),
		create(foreignID, newEnrollment, courseB, 50, 100, ""))
	if min(left, right) != 201 || max(left, right) != 400 {
		t.Fatalf("mismatched concurrent enrollment assignment returned %d and %d", left, right)
	}
	if json.Unmarshal(f.call(200, "GET", root+"?enrollmentId="+newEnrollment, admin, "").Body.Bytes(), &page) != nil || len(page.Data) != 1 {
		t.Fatal("mismatched enrollment assignments did not share one scope")
	}
}
