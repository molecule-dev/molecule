// Package course manages an organization's courses, content and enrollments.
package course

import (
	"encoding/json"
	"errors"
	"math"
	"strings"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

const Category = "resource.course"

var (
	ErrNotFound       = errors.New("course: record not found")
	ErrInput          = errors.New("course: invalid input")
	ErrSlugTaken      = errors.New("course: slug already belongs to a course in this organization")
	ErrNotCourseStaff = errors.New("course: an active staff enrollment is required")
	ErrNotEnrolled    = errors.New("course: active enrollment is required")
)

type Status string
type EnrollmentRole string
type EnrollmentStatus string
type ItemKind string

const (
	Draft     Status = "draft"
	Published Status = "published"
	Archived  Status = "archived"

	Student           EnrollmentRole = "student"
	Instructor        EnrollmentRole = "instructor"
	TeachingAssistant EnrollmentRole = "ta"
	Observer          EnrollmentRole = "observer"

	Active    EnrollmentStatus = "active"
	Invited   EnrollmentStatus = "invited"
	Completed EnrollmentStatus = "completed"
	Dropped   EnrollmentStatus = "dropped"

	Video      ItemKind = "video"
	Reading    ItemKind = "reading"
	Quiz       ItemKind = "quiz"
	Assignment ItemKind = "assignment"
)

type Course struct {
	ID          string  `json:"id"`
	OrgID       string  `json:"org_id"`
	Title       string  `json:"title"`
	Description *string `json:"description"`
	Slug        *string `json:"slug"`
	Status      Status  `json:"status"`
	CreatedBy   string  `json:"created_by"`
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
}

type Module struct {
	ID        string `json:"id"`
	CourseID  string `json:"course_id"`
	Title     string `json:"title"`
	SortOrder int    `json:"sort_order"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

type ModuleItem struct {
	ID        string          `json:"id"`
	ModuleID  string          `json:"module_id"`
	Kind      ItemKind        `json:"kind"`
	Payload   json.RawMessage `json:"payload"`
	SortOrder int             `json:"sort_order"`
	CreatedAt string          `json:"created_at"`
	UpdatedAt string          `json:"updated_at"`
}

type Enrollment struct {
	ID         string           `json:"id"`
	UserID     string           `json:"user_id"`
	CourseID   string           `json:"course_id"`
	Role       EnrollmentRole   `json:"role"`
	Status     EnrollmentStatus `json:"status"`
	EnrolledAt string           `json:"enrolled_at"`
	UpdatedAt  string           `json:"updated_at"`
}

type CreateCourse struct {
	Title       string  `json:"title"`
	Description *string `json:"description"`
	Slug        *string `json:"slug"`
	Status      Status  `json:"status"`
}

type CourseUpdate struct {
	Title       *string                        `json:"title"`
	Description resourcewire.Optional[*string] `json:"description"`
	Slug        resourcewire.Optional[*string] `json:"slug"`
	Status      *Status                        `json:"status"`
}

type ModuleInput struct {
	Title     *string `json:"title"`
	SortOrder *int    `json:"sort_order"`
}

type ItemInput struct {
	Kind      *ItemKind       `json:"kind"`
	Payload   json.RawMessage `json:"payload"`
	SortOrder *int            `json:"sort_order"`
}

type EnrollmentInput struct {
	Role   *EnrollmentRole   `json:"role"`
	Status *EnrollmentStatus `json:"status"`
}

type Query struct {
	Limit, Offset int
	// LimitSet distinguishes a count-only page from the default when Limit is zero.
	LimitSet bool
	Status   Status
}

type Page struct {
	Data   []Course `json:"data"`
	Total  int64    `json:"total"`
	Limit  int      `json:"limit"`
	Offset int      `json:"offset"`
}

type EnrollmentQuery struct {
	Role   EnrollmentRole
	Status EnrollmentStatus
}

func validStatus(value Status) bool {
	return value == Draft || value == Published || value == Archived
}

func validEnrollmentStatus(value EnrollmentStatus) bool {
	return value == Active || value == Invited || value == Completed || value == Dropped
}

func validRole(value EnrollmentRole) bool {
	return value == Student || value == Instructor || value == TeachingAssistant || value == Observer
}

func validKind(value ItemKind) bool {
	return value == Video || value == Reading || value == Quiz || value == Assignment
}

func validTitle(value string) bool {
	return strings.TrimSpace(value) != "" && len(value) <= 4096 && !strings.ContainsRune(value, 0)
}

func validText(value *string) bool {
	return value == nil || len(*value) <= 1<<20 && !strings.ContainsRune(*value, 0)
}

func validSlug(value *string) bool {
	return validText(value) && (value == nil || len(*value) <= 255)
}

func validOrder(value *int) bool {
	return value == nil || *value >= math.MinInt32 && *value <= math.MaxInt32
}
