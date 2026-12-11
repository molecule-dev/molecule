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
	countOnly, err := team.ListCourses(ctx, course.Query{Status: course.Published, LimitSet: true})
	if err != nil || countOnly.Total != 1 || countOnly.Limit != 0 || countOnly.Data == nil || len(countOnly.Data) != 0 {
		t.Fatal("an explicit zero limit did not return only the scoped count")
	}
	defaultPage, err := team.ListCourses(ctx, course.Query{})
	if err != nil || defaultPage.Limit != 20 || len(defaultPage.Data) != 1 {
		t.Fatal("the default course page did not use the TypeScript default")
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
	revised := "Go revised module"
	if _, err := foreign.UpdateModule(ctx, a.ID, course.ModuleInput{Title: &revised}); !errors.Is(err, course.ErrNotFound) {
		t.Fatal("a foreign organization updated a module")
	}
	if updated, err := team.UpdateModule(ctx, a.ID, course.ModuleInput{Title: &revised}); err != nil ||
		updated.Title != revised || updated.CourseID != first.ID || updated.SortOrder != later {
		t.Fatal("module update replaced fields outside its patch")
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
	tempItem, err := team.CreateItem(ctx, b.ID, course.ItemInput{Kind: &kind})
	if err != nil || string(tempItem.Payload) != "{}" {
		t.Fatal("the omitted item payload did not default to an object")
	}
	if removed, err := foreign.DeleteItem(ctx, tempItem.ID); err != nil || removed {
		t.Fatal("a foreign organization deleted a module item")
	}
	if removed, err := team.DeleteItem(ctx, tempItem.ID); err != nil || !removed {
		t.Fatal("the owning organization could not delete a module item")
	}
	if removed, err := team.DeleteModule(ctx, b.ID); err != nil || !removed {
		t.Fatal("the owning organization could not delete a module")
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
	if found, err := team.ReadEnrollment(ctx, first.ID, assistant); err != nil || found.ID != staff.ID {
		t.Fatal("the enrollment could not be read by course and user")
	}
	if removed, err := foreign.DeleteEnrollment(ctx, staff.ID); err != nil || removed {
		t.Fatal("a foreign organization revoked another team's enrollment")
	}
	if removed, err := team.DeleteEnrollment(ctx, staff.ID); err != nil || !removed {
		t.Fatal("the owning organization could not revoke an enrollment")
	}
	if allowed, err := team.IsCourseStaff(ctx, first.ID, assistant); err != nil || allowed {
		t.Fatal("revoked enrollment retained staff access")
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
