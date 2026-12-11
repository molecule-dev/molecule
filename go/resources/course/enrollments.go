package course

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func enrollmentFromRow(row database.Record) Enrollment {
	return Enrollment{ID: idField(row, "id"), UserID: idField(row, "user_id"), CourseID: idField(row, "course_id"),
		Role: EnrollmentRole(text(row, "role")), Status: EnrollmentStatus(text(row, "status")),
		EnrolledAt: resourcewire.Time(row["enrolled_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

// Enroll returns the existing enrollment on retry, preserving its role and status.
func (o *Organization) Enroll(ctx context.Context, courseID, user string, role EnrollmentRole, status EnrollmentStatus) (Enrollment, error) {
	if status == "" {
		status = Active
	}
	if !uuid.Valid(user) || !validRole(role) || !validEnrollmentStatus(status) {
		return Enrollment{}, ErrInput
	}
	if _, err := o.ReadCourse(ctx, courseID); err != nil {
		return Enrollment{}, err
	}
	now := o.service.clock().UTC()
	row, err := resourcewire.ReadOrCreate(ctx, o.service.store, enrollments, []database.Condition{eq("course_id", courseID), eq("user_id", user)},
		database.Record{"id": uuid.New(), "course_id": courseID, "user_id": user, "role": role, "status": status,
			"enrolled_at": now, "updated_at": now})
	return enrollmentFromRow(row), err
}

func (o *Organization) readEnrollment(ctx context.Context, courseID, user string) (Enrollment, error) {
	if !uuid.Valid(user) {
		return Enrollment{}, ErrNotFound
	}
	row, err := o.service.store.FindOne(ctx, enrollments, []database.Condition{eq("course_id", courseID), eq("user_id", user)})
	if err == nil && row == nil {
		err = ErrNotFound
	}
	return enrollmentFromRow(row), err
}

func (o *Organization) ReadEnrollment(ctx context.Context, courseID, user string) (Enrollment, error) {
	if _, err := o.ReadCourse(ctx, courseID); err != nil {
		return Enrollment{}, err
	}
	return o.readEnrollment(ctx, courseID, user)
}

func (o *Organization) enrollmentByID(ctx context.Context, id string) (Enrollment, error) {
	row, err := o.find(ctx, enrollments, id)
	if err != nil {
		return Enrollment{}, err
	}
	result := enrollmentFromRow(row)
	if _, err := o.ReadCourse(ctx, result.CourseID); err != nil {
		return Enrollment{}, err
	}
	return result, nil
}

func (o *Organization) UpdateEnrollment(ctx context.Context, id string, input EnrollmentInput) (Enrollment, error) {
	if _, err := o.enrollmentByID(ctx, id); err != nil {
		return Enrollment{}, err
	}
	values := make(database.Record)
	if input.Role != nil {
		if !validRole(*input.Role) {
			return Enrollment{}, ErrInput
		}
		values["role"] = *input.Role
	}
	if input.Status != nil {
		if !validEnrollmentStatus(*input.Status) {
			return Enrollment{}, ErrInput
		}
		values["status"] = *input.Status
	}
	row, err := o.update(ctx, enrollments, id, values)
	return enrollmentFromRow(row), err
}

func (o *Organization) DeleteEnrollment(ctx context.Context, id string) (bool, error) {
	if _, err := o.enrollmentByID(ctx, id); err != nil {
		if errors.Is(err, ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	return o.remove(ctx, enrollments, id)
}

func (o *Organization) ListEnrollments(ctx context.Context, courseID string, options EnrollmentQuery) ([]Enrollment, error) {
	if _, err := o.ReadCourse(ctx, courseID); err != nil {
		return nil, err
	}
	where := []database.Condition{eq("course_id", courseID)}
	if options.Role != "" {
		if !validRole(options.Role) {
			return nil, ErrInput
		}
		where = append(where, eq("role", options.Role))
	}
	if options.Status != "" {
		if !validEnrollmentStatus(options.Status) {
			return nil, ErrInput
		}
		where = append(where, eq("status", options.Status))
	}
	rows, err := o.service.store.FindMany(ctx, enrollments, database.FindOptions{Where: where,
		Order: []database.Order{{Field: "enrolled_at", Chronological: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Enrollment, 0, len(rows))
	for _, row := range rows {
		result = append(result, enrollmentFromRow(row))
	}
	return result, nil
}

func (o *Organization) IsEnrolled(ctx context.Context, courseID, user string) (bool, error) {
	result, err := o.ReadEnrollment(ctx, courseID, user)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	return result.Status == Active, err
}

func (o *Organization) IsCourseStaff(ctx context.Context, courseID, user string) (bool, error) {
	result, err := o.ReadCourse(ctx, courseID)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return o.staffStatus(ctx, result, user)
}

func (o *Organization) staffStatus(ctx context.Context, course Course, user string) (bool, error) {
	if course.CreatedBy == user {
		return true, nil
	}
	enrollment, err := o.readEnrollment(ctx, course.ID, user)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	return enrollment.Status == Active && (enrollment.Role == Instructor || enrollment.Role == TeachingAssistant), err
}

func (o *Organization) RequireCourseStaff(ctx context.Context, courseID, user string) error {
	result, err := o.ReadCourse(ctx, courseID)
	if err != nil {
		return err
	}
	allowed, err := o.staffStatus(ctx, result, user)
	if err == nil && !allowed {
		return ErrNotCourseStaff
	}
	return err
}

func (o *Organization) RequireEnrolled(ctx context.Context, courseID, user string) error {
	if _, err := o.ReadCourse(ctx, courseID); err != nil {
		return err
	}
	enrollment, err := o.readEnrollment(ctx, courseID, user)
	if errors.Is(err, ErrNotFound) || err == nil && enrollment.Status != Active {
		return ErrNotEnrolled
	}
	return err
}
