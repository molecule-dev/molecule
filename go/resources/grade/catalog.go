package grade

import (
	"context"
	"math"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "grades"
const LockTable = "grade_scope_locks"

const (
	PermissionAction   = "manage"
	PermissionResource = "grade"
	AdminPermission    = PermissionResource + ":" + PermissionAction
)

type Catalog struct {
	store        database.TransactionalDataStore
	access       permissions.Provider
	clock        func() time.Time
	sessionAdmin string
}

func New(store database.TransactionalDataStore, access permissions.Provider, clock func() time.Time) (*Catalog, error) {
	if store == nil {
		return nil, ErrInput
	}
	if clock == nil {
		clock = time.Now
	}
	return &Catalog{store: store, access: access, clock: clock}, nil
}

// ForVerifiedSession confines signed authorization claims to one authenticated actor.
func (c *Catalog) ForVerifiedSession(session jwt.Claims) *Catalog {
	scoped := *c
	scoped.sessionAdmin = ""
	if session.Authorization.AllowsAdministration(AdminPermission) {
		scoped.sessionAdmin = session.UserID
	}
	return &scoped
}

// Editor is a short-lived capability for an authorized grade manager.
type Editor struct{ catalog *Catalog }

func (c *Catalog) admin(ctx context.Context, actor string) bool {
	return uuid.Valid(actor) && (c.sessionAdmin == actor ||
		permissions.UserAllowed(ctx, c.access, actor, PermissionAction, PermissionResource))
}

func (c *Catalog) Editor(ctx context.Context, actor string) (*Editor, error) {
	if !c.admin(ctx, actor) {
		return nil, ErrForbidden
	}
	return &Editor{c}, nil
}

func eq(key string, value any) database.Condition {
	return database.Condition{Field: key, Operator: database.Equal, Value: value}
}

func fromRow(row database.Record) Grade {
	number := func(key string) float64 {
		switch value := row[key].(type) {
		case float32:
			return float64(value)
		case float64:
			return value
		case int64:
			return float64(value)
		default:
			return 0
		}
	}
	return Grade{ID: resourcewire.ID(row["id"]), EnrollmentID: resourcewire.ID(row["enrollmentId"]), AssignmentID: resourcewire.ID(row["assignmentId"]),
		UserID: resourcewire.ID(row["userId"]), CourseID: resourcewire.ID(row["courseId"]), ScorePoints: number("scorePoints"), MaxPoints: number("maxPoints"),
		Letter: resourcewire.OptionalString(row["letter"]), Comment: resourcewire.OptionalString(row["comment"]),
		PostedAt: resourcewire.Time(row["postedAt"]), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func lookup(ctx context.Context, store database.DataStore, id string) (Grade, error) {
	if !uuid.Valid(id) {
		return Grade{}, ErrNotFound
	}
	row, err := store.FindByID(ctx, table, id)
	if err == nil && row == nil {
		err = ErrNotFound
	}
	return fromRow(row), err
}

func (c *Catalog) Read(ctx context.Context, actor, id string) (Grade, error) {
	if !uuid.Valid(actor) {
		return Grade{}, ErrForbidden
	}
	value, err := lookup(ctx, c.store, id)
	if err != nil {
		return Grade{}, err
	}
	if actor != value.UserID && !c.admin(ctx, actor) {
		return Grade{}, ErrForbidden
	}
	return value, nil
}

func (c *Catalog) List(ctx context.Context, actor string, query Query) (Page, error) {
	if !uuid.Valid(actor) {
		return Page{}, ErrForbidden
	}
	if query.PerPage == 0 {
		query.PerPage = 20
	}
	page := Page{Data: []Grade{}, Page: max(1, query.Page), PerPage: min(100, max(1, query.PerPage))}
	if page.Page-1 > math.MaxInt/page.PerPage {
		return page, nil
	}
	if !c.admin(ctx, actor) {
		query.UserID = actor
	}
	var where []database.Condition
	for _, filter := range []struct{ key, value string }{
		{"enrollmentId", query.EnrollmentID}, {"assignmentId", query.AssignmentID}, {"userId", query.UserID}, {"courseId", query.CourseID},
	} {
		if filter.value != "" {
			if !uuid.Valid(filter.value) {
				return page, nil
			}
			where = append(where, eq(filter.key, filter.value))
		}
	}
	limit := int(page.PerPage)
	rows, err := c.store.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &limit, Offset: int((page.Page - 1) * page.PerPage),
		Order: []database.Order{{Field: "postedAt", Chronological: true, Descending: true}, {Field: "id"}}})
	if err != nil {
		return Page{}, err
	}
	for _, row := range rows {
		page.Data = append(page.Data, fromRow(row))
	}
	return page, nil
}

func (e *Editor) Create(ctx context.Context, input Create) (Grade, error) {
	if e == nil || e.catalog == nil {
		return Grade{}, ErrForbidden
	}
	if !uuid.Valid(input.EnrollmentID) || !uuid.Valid(input.AssignmentID) || !uuid.Valid(input.UserID) || !uuid.Valid(input.CourseID) {
		return Grade{}, ErrReferences
	}
	if input.ScorePoints == nil || input.MaxPoints == nil {
		return Grade{}, ErrNumeric
	}
	if err := validatePoints(*input.ScorePoints, *input.MaxPoints); err != nil {
		return Grade{}, err
	}
	if !validDetails(input.Comment, input.Scale) {
		return Grade{}, ErrInput
	}
	now := e.catalog.clock().UTC()
	letter := ResolveLetter(*Percent(*input.ScorePoints, *input.MaxPoints), input.Scale)
	var grade Grade
	err := e.catalog.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := resourcewire.LockShard(ctx, tx, LockTable, input.EnrollmentID); err != nil {
			return err
		}
		current, err := tx.FindOne(ctx, table, []database.Condition{eq("enrollmentId", input.EnrollmentID)})
		if err != nil {
			return err
		}
		if current != nil && (resourcewire.ID(current["userId"]) != input.UserID || resourcewire.ID(current["courseId"]) != input.CourseID) {
			return ErrReferences
		}
		row, err := tx.Create(ctx, table, database.Record{"id": uuid.New(), "enrollmentId": input.EnrollmentID,
			"assignmentId": input.AssignmentID, "userId": input.UserID, "courseId": input.CourseID, "scorePoints": *input.ScorePoints,
			"maxPoints": *input.MaxPoints, "letter": letter, "comment": input.Comment, "postedAt": now, "createdAt": now, "updatedAt": now})
		if err == nil {
			grade = fromRow(row.Data)
		}
		return err
	})
	return grade, err
}

func (e *Editor) Update(ctx context.Context, id string, input Update) (Grade, error) {
	if e == nil || e.catalog == nil {
		return Grade{}, ErrForbidden
	}
	if !uuid.Valid(id) {
		return Grade{}, ErrNotFound
	}
	var result Grade
	err := e.catalog.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := tx.UpdateMany(ctx, table, []database.Condition{eq("id", id)}, database.Record{"id": id})
		if err != nil {
			return err
		}
		if locked.Affected == 0 {
			return ErrNotFound
		}
		current, err := lookup(ctx, tx, id)
		if err != nil {
			return err
		}
		score, maximum := current.ScorePoints, current.MaxPoints
		values := database.Record{"updatedAt": e.catalog.clock().UTC()}
		if input.ScorePoints != nil {
			score = *input.ScorePoints
			values["scorePoints"] = score
		}
		if input.MaxPoints != nil {
			maximum = *input.MaxPoints
			values["maxPoints"] = maximum
		}
		if err := validatePoints(score, maximum); err != nil {
			return err
		}
		if !validDetails(input.Comment.Value, input.Scale) {
			return ErrInput
		}
		if input.Comment.Set {
			values["comment"] = input.Comment.Value
		}
		if input.Scale != nil {
			values["letter"] = ResolveLetter(*Percent(score, maximum), input.Scale)
		}
		row, err := tx.UpdateByID(ctx, table, id, values)
		if err == nil {
			result = fromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (e *Editor) Delete(ctx context.Context, id string) error {
	if e == nil || e.catalog == nil {
		return ErrForbidden
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	result, err := e.catalog.store.DeleteByID(ctx, table, id)
	if err == nil && result.Affected == 0 {
		return ErrNotFound
	}
	return err
}
