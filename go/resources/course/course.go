package course

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const courses = "courses"
const modules = "course_modules"
const items = "course_module_items"
const enrollments = "course_enrollments"

type Service struct {
	store database.DataStore
	clock func() time.Time
}

// New constructs a service for use by trusted application code.
func New(store database.DataStore, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, ErrInput
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, clock}, nil
}

// Organization restricts all subsequent operations to a trusted organization ID.
type Organization struct {
	service *Service
	id      string
}

func (s *Service) Organization(id string) (*Organization, error) {
	if !uuid.Valid(id) {
		return nil, ErrInput
	}
	return &Organization{s, id}, nil
}

func eq(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func idField(row database.Record, field string) string { return resourcewire.ID(row[field]) }

func text(row database.Record, field string) string {
	value, _ := row[field].(string)
	return value
}

func number(row database.Record, field string) int {
	switch value := row[field].(type) {
	case int:
		return value
	case int32:
		return int(value)
	case int64:
		return int(value)
	default:
		return 0
	}
}

func (o *Organization) create(ctx context.Context, table string, values database.Record, timeColumn string) (database.Record, error) {
	now := o.service.clock().UTC()
	values["id"], values[timeColumn], values["updated_at"] = uuid.New(), now, now
	result, err := o.service.store.Create(ctx, table, values)
	return result.Data, err
}

func (o *Organization) update(ctx context.Context, table, id string, values database.Record) (database.Record, error) {
	values["updated_at"] = o.service.clock().UTC()
	result, err := o.service.store.UpdateByID(ctx, table, id, values)
	if err == nil && result.Data == nil {
		err = ErrNotFound
	}
	return result.Data, err
}

func (o *Organization) remove(ctx context.Context, table, id string) (bool, error) {
	result, err := o.service.store.DeleteByID(ctx, table, id)
	return result.Affected != 0, err
}

func (o *Organization) find(ctx context.Context, table, id string, filters ...database.Condition) (database.Record, error) {
	if !uuid.Valid(id) {
		return nil, ErrNotFound
	}
	row, err := o.service.store.FindOne(ctx, table, append(filters, eq("id", id)))
	if err == nil && row == nil {
		err = ErrNotFound
	}
	return row, err
}

func courseFromRow(row database.Record) Course {
	return Course{ID: idField(row, "id"), OrgID: idField(row, "org_id"), Title: text(row, "title"), Status: Status(text(row, "status")),
		Description: resourcewire.OptionalString(row["description"]), Slug: resourcewire.OptionalString(row["slug"]),
		CreatedBy: idField(row, "created_by"), CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

func translateSlug(err error) error {
	var duplicate *database.UniqueViolation
	if errors.As(err, &duplicate) {
		return ErrSlugTaken
	}
	return err
}

func (o *Organization) CreateCourse(ctx context.Context, actor string, input CreateCourse) (Course, error) {
	if input.Status == "" {
		input.Status = Draft
	}
	if !uuid.Valid(actor) || !validTitle(input.Title) || !validStatus(input.Status) || !validText(input.Description) || !validSlug(input.Slug) {
		return Course{}, ErrInput
	}
	row, err := o.create(ctx, courses, database.Record{"org_id": o.id, "title": input.Title, "description": input.Description,
		"slug": input.Slug, "status": input.Status, "created_by": actor}, "created_at")
	return courseFromRow(row), translateSlug(err)
}

func (o *Organization) ReadCourse(ctx context.Context, id string) (Course, error) {
	row, err := o.find(ctx, courses, id, eq("org_id", o.id))
	return courseFromRow(row), err
}

func (o *Organization) UpdateCourse(ctx context.Context, id string, input CourseUpdate) (Course, error) {
	if _, err := o.ReadCourse(ctx, id); err != nil {
		return Course{}, err
	}
	values := make(database.Record)
	if input.Title != nil {
		if !validTitle(*input.Title) {
			return Course{}, ErrInput
		}
		values["title"] = *input.Title
	}
	if input.Description.Set {
		if !validText(input.Description.Value) {
			return Course{}, ErrInput
		}
		values["description"] = input.Description.Value
	}
	if input.Slug.Set {
		if !validSlug(input.Slug.Value) {
			return Course{}, ErrInput
		}
		values["slug"] = input.Slug.Value
	}
	if input.Status != nil {
		if !validStatus(*input.Status) {
			return Course{}, ErrInput
		}
		values["status"] = *input.Status
	}
	row, err := o.update(ctx, courses, id, values)
	return courseFromRow(row), translateSlug(err)
}

func (o *Organization) DeleteCourse(ctx context.Context, id string) (bool, error) {
	if !uuid.Valid(id) {
		return false, nil
	}
	result, err := o.service.store.DeleteMany(ctx, courses, []database.Condition{eq("org_id", o.id), eq("id", id)})
	return result.Affected != 0, err
}

func (o *Organization) ListCourses(ctx context.Context, query Query) (Page, error) {
	if query.Limit == 0 && !query.LimitSet {
		query.Limit = 20
	}
	if query.Limit < 0 {
		query.Limit = 1
	}
	page := Page{Data: []Course{}, Limit: min(100, query.Limit), Offset: max(0, query.Offset)}
	where := []database.Condition{eq("org_id", o.id)}
	if query.Status != "" {
		if !validStatus(query.Status) {
			return Page{}, ErrInput
		}
		where = append(where, eq("status", query.Status))
	}
	var err error
	page.Total, err = o.service.store.Count(ctx, courses, where)
	if err != nil || page.Limit == 0 || int64(page.Offset) >= page.Total {
		return page, err
	}
	rows, err := o.service.store.FindMany(ctx, courses, database.FindOptions{Where: where, Limit: &page.Limit, Offset: page.Offset,
		Order: []database.Order{{Field: "created_at", Descending: true, Chronological: true}, {Field: "id"}}})
	if err != nil {
		return Page{}, err
	}
	for _, row := range rows {
		page.Data = append(page.Data, courseFromRow(row))
	}
	return page, nil
}
