package app

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/resources/course"
)

func TestSQLiteCourseService(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-courses.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite course fixture")
	}
	courseService(t, pool)
}

func TestPostgreSQLCourseService(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL course fixture")
	}
	courseService(t, pool)
}

func courseService(t *testing.T, pool database.Pool) {
	ctx := t.Context()
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceCourse}})
	service, ok := bond.Get[*course.Service](f.runtime.Registry(), course.Category)
	if !ok || service == nil {
		t.Fatal("opt-in course service did not register in the app")
	}
	firstOrg, secondOrg := randomID(), randomID()
	team, err := service.Organization(firstOrg)
	if err != nil {
		t.Fatal("could not scope the team course service")
	}
	foreign, err := service.Organization(secondOrg)
	if err != nil {
		t.Fatal("could not scope the second team course service")
	}
	lead, student, assistant := randomID(), randomID(), randomID()
	slug := "go-course-intro"
	input := course.CreateCourse{Title: "Go Intro", Slug: &slug}
	first, err := team.CreateCourse(ctx, lead, input)
	if err != nil {
		t.Fatalf("course creation returned %T", err)
	}
	if first.ID == "" || first.OrgID != firstOrg || first.Status != course.Draft || first.CreatedBy != lead || first.CreatedAt == "" {
		t.Fatalf("course creation wire fields: id=%t organization=%t draft=%t creator=%t timestamp=%t", first.ID != "", first.OrgID == firstOrg,
			first.Status == course.Draft, first.CreatedBy == lead, first.CreatedAt != "")
	}
	if _, err := team.CreateCourse(ctx, lead, input); !errors.Is(err, course.ErrSlugTaken) {
		t.Fatal("course slug was not reserved within its organization")
	}
	if _, err := foreign.CreateCourse(ctx, lead, input); err != nil {
		t.Fatal("different organization could not use the same slug")
	}
	if value, err := foreign.ReadCourse(ctx, first.ID); !errors.Is(err, course.ErrNotFound) || value.Title != "" {
		t.Fatal("foreign organization received private course data")
	}
	if err := team.RequireCourseStaff(ctx, first.ID, lead); err != nil {
		t.Fatal("course creator did not receive the lead role")
	}
	if err := team.RequireEnrolled(ctx, first.ID, lead); !errors.Is(err, course.ErrNotEnrolled) {
		t.Fatal("course creator was implicitly enrolled")
	}
	published := course.Published
	modified, err := team.UpdateCourse(ctx, first.ID, course.CourseUpdate{Status: &published, Slug: resourcewire.Optional[*string]{Set: true}})
	if err != nil || modified.Slug != nil || modified.CreatedBy != lead || modified.Status != course.Published {
		t.Fatal("course patch lost explicit null or immutable creator")
	}
	page, err := team.ListCourses(ctx, course.Query{Status: course.Published, Limit: 1})
	if err != nil || page.Total != 1 || len(page.Data) != 1 || page.Data[0].ID != first.ID {
		t.Fatal("organization list lost status filter, scope, or pagination")
	}
	title, later, earlier := "Go module", 2, 1
	a, err := team.CreateModule(ctx, first.ID, course.ModuleInput{Title: &title, SortOrder: &later})
	if err != nil {
		t.Fatal("could not create course module")
	}
	b, err := team.CreateModule(ctx, first.ID, course.ModuleInput{Title: &title, SortOrder: &earlier})
	if err != nil {
		t.Fatal("could not create module at an earlier position")
	}
	modules, err := team.ListModules(ctx, first.ID)
	if err != nil || len(modules) != 2 || modules[0].ID != b.ID || modules[1].ID != a.ID {
		t.Fatal("module list ignored the persisted order")
	}
	kind := course.Video
	item, err := team.CreateItem(ctx, a.ID, course.ItemInput{Kind: &kind, Payload: json.RawMessage(`"go-file-url"`)})
	if err != nil || string(item.Payload) != `"go-file-url"` || item.ModuleID != a.ID || item.Kind != course.Video {
		t.Fatal("item creation did not preserve a JSON string payload")
	}
	if other, err := foreign.ReadItem(ctx, item.ID); !errors.Is(err, course.ErrNotFound) || other.Payload != nil {
		t.Fatal("module item bypassed course organization isolation")
	}
	item, err = team.UpdateItem(ctx, item.ID, course.ItemInput{Payload: json.RawMessage(`null`), SortOrder: &later})
	if err != nil || string(item.Payload) != "null" || item.SortOrder != later {
		t.Fatal("item patch did not preserve the explicit JSON null")
	}
	items, err := team.ListItems(ctx, a.ID)
	if err != nil || len(items) != 1 || items[0].ID != item.ID || string(items[0].Payload) != "null" {
		t.Fatal("list did not return the persisted module item")
	}
	enrollmentResults := make(chan course.Enrollment, 8)
	enrollmentErrors := make(chan error, 8)
	for range 8 {
		go func() {
			enrollment, err := team.Enroll(ctx, first.ID, student, course.Student, "")
			enrollmentResults <- enrollment
			enrollmentErrors <- err
		}()
	}
	var studentID string
	for range 8 {
		enrollment := <-enrollmentResults
		if err := <-enrollmentErrors; err != nil || enrollment.ID == "" || studentID != "" && studentID != enrollment.ID {
			t.Fatal("concurrent enrollment was not idempotent")
		}
		studentID = enrollment.ID
	}
	retry, err := team.Enroll(ctx, first.ID, student, course.Instructor, course.Completed)
	if err != nil || retry.ID != studentID || retry.Role != course.Student || retry.Status != course.Active {
		t.Fatal("enrollment retry elevated an existing role or replaced status")
	}
	if err := team.RequireCourseStaff(ctx, first.ID, student); !errors.Is(err, course.ErrNotCourseStaff) ||
		team.RequireEnrolled(ctx, first.ID, student) != nil {
		t.Fatal("student enrollment was confused with a staff role")
	}
	staff, err := team.Enroll(ctx, first.ID, assistant, course.TeachingAssistant, course.Invited)
	if err != nil || !errors.Is(team.RequireCourseStaff(ctx, first.ID, assistant), course.ErrNotCourseStaff) {
		t.Fatal("invited assistant had active staff access")
	}
	active := course.Active
	staff, err = team.UpdateEnrollment(ctx, staff.ID, course.EnrollmentInput{Status: &active})
	if err != nil || staff.Status != course.Active || team.RequireCourseStaff(ctx, first.ID, assistant) != nil {
		t.Fatal("active assistant did not receive staff access")
	}
	listed, err := team.ListEnrollments(ctx, first.ID, course.EnrollmentQuery{Role: course.TeachingAssistant, Status: course.Active})
	if err != nil || len(listed) != 1 || listed[0].ID != staff.ID {
		t.Fatal("enrollment filtering crossed role or status")
	}
	if deleted, err := foreign.DeleteCourse(ctx, first.ID); err != nil || deleted {
		t.Fatal("foreign organization removed another team's course")
	}
	if deleted, err := team.DeleteCourse(ctx, first.ID); err != nil || !deleted {
		t.Fatal("course could not be deleted")
	}
	for _, query := range []string{
		`SELECT "id" FROM "course_modules" WHERE "course_id"=$1`,
		`SELECT "id" FROM "course_enrollments" WHERE "course_id"=$1`,
	} {
		rows, err := pool.Query(ctx, query, first.ID)
		if err != nil || len(rows.Values) != 0 {
			t.Fatal("course deletion left orphaned children")
		}
	}
	if rows, err := pool.Query(ctx, `SELECT "id" FROM "course_module_items" WHERE "id"=$1`, item.ID); err != nil || len(rows.Values) != 0 {
		t.Fatal("course deletion did not cascade to module items")
	}
}
