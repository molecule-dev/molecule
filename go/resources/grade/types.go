// Package grade manages protected student grades and aggregates.
package grade

import (
	"errors"
	"math"
	"strings"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

var (
	ErrNotFound   = errors.New("grade: record not found")
	ErrForbidden  = errors.New("grade: access denied")
	ErrNoGrades   = errors.New("grade: no grades available")
	ErrReferences = errors.New("grade: invalid foreign keys")
	ErrNumeric    = errors.New("grade: points must be numeric")
	ErrMaximum    = errors.New("grade: maximum must be positive")
	ErrScore      = errors.New("grade: score exceeds the allowed range")
	ErrInput      = errors.New("grade: invalid input")
)

type Grade struct {
	ID           string  `json:"id"`
	EnrollmentID string  `json:"enrollmentId"`
	AssignmentID string  `json:"assignmentId"`
	UserID       string  `json:"userId"`
	CourseID     string  `json:"courseId"`
	ScorePoints  float64 `json:"scorePoints"`
	MaxPoints    float64 `json:"maxPoints"`
	Letter       *string `json:"letter"`
	Comment      *string `json:"comment"`
	PostedAt     string  `json:"postedAt"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

type Rung struct {
	Letter     string  `json:"letter"`
	MinPercent float64 `json:"minPercent"`
	GPAPoints  float64 `json:"gpaPoints"`
}

type Scale struct {
	Name  string `json:"name"`
	Rungs []Rung `json:"rungs"`
}

type Create struct {
	EnrollmentID string   `json:"enrollmentId"`
	AssignmentID string   `json:"assignmentId"`
	UserID       string   `json:"userId"`
	CourseID     string   `json:"courseId"`
	ScorePoints  *float64 `json:"scorePoints"`
	MaxPoints    *float64 `json:"maxPoints"`
	Comment      *string  `json:"comment"`
	Scale        *Scale   `json:"scale"`
}

type Update struct {
	ScorePoints *float64                       `json:"scorePoints"`
	MaxPoints   *float64                       `json:"maxPoints"`
	Comment     resourcewire.Optional[*string] `json:"comment"`
	Scale       *Scale                         `json:"scale"`
}

type Query struct {
	EnrollmentID, AssignmentID, UserID, CourseID string
	Page, PerPage                                int64
}

type Page struct {
	Data    []Grade `json:"data"`
	Page    int64   `json:"page"`
	PerPage int64   `json:"perPage"`
}

type Average struct {
	EnrollmentID   string   `json:"enrollmentId"`
	UserID         string   `json:"userId"`
	CourseID       string   `json:"courseId"`
	EarnedPoints   float64  `json:"earnedPoints"`
	PossiblePoints float64  `json:"possiblePoints"`
	Percent        *float64 `json:"averagePercent"`
	Letter         *string  `json:"letter"`
	GradeCount     int      `json:"gradeCount"`
}

type GPA struct {
	UserID      string  `json:"userId"`
	Value       float64 `json:"gpa"`
	CourseCount int     `json:"courseCount"`
}

type TranscriptLine struct {
	CourseID     string   `json:"courseId"`
	EnrollmentID string   `json:"enrollmentId"`
	Percent      *float64 `json:"averagePercent"`
	Letter       *string  `json:"letter"`
	GradeCount   int      `json:"gradeCount"`
}

type Transcript struct {
	UserID string           `json:"userId"`
	Lines  []TranscriptLine `json:"lines"`
	GPA    *float64         `json:"gpa"`
}

// DefaultScale returns the US 4.0 plus/minus scale as a caller-owned copy.
func DefaultScale() Scale {
	return Scale{Name: "US 4.0 plus/minus", Rungs: []Rung{
		{"A", 93, 4.0}, {"A-", 90, 3.7}, {"B+", 87, 3.3}, {"B", 83, 3.0}, {"B-", 80, 2.7},
		{"C+", 77, 2.3}, {"C", 73, 2.0}, {"C-", 70, 1.7}, {"D+", 67, 1.3}, {"D", 60, 1.0}, {"F", 0, 0},
	}}
}

// ResolveRung selects the highest matching inclusive threshold without changing the scale.
func ResolveRung(percent float64, scale *Scale) (Rung, bool) {
	var best Rung
	var found bool
	if scale != nil {
		for _, rung := range scale.Rungs {
			if percent >= rung.MinPercent && (!found || rung.MinPercent > best.MinPercent) {
				best, found = rung, true
			}
		}
	}
	return best, found
}

func ResolveLetter(percent float64, scale *Scale) *string {
	if rung, found := ResolveRung(percent, scale); found {
		return &rung.Letter
	}
	return nil
}

func Percent(score, possible float64) *float64 {
	if !finite(score) || !finite(possible) || possible <= 0 {
		return nil
	}
	result := score / possible * 100
	if !finite(result) {
		return nil
	}
	return &result
}

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }

func validatePoints(score, possible float64) error {
	switch {
	case !finite(score) || !finite(possible):
		return ErrNumeric
	case possible <= 0:
		return ErrMaximum
	case score < 0 || score > possible:
		return ErrScore
	default:
		return nil
	}
}

func validDetails(comment *string, scale *Scale) bool {
	if comment != nil && (len(*comment) > 1<<20 || strings.ContainsRune(*comment, 0)) {
		return false
	}
	if scale == nil {
		return true
	}
	if len(scale.Rungs) > 256 {
		return false
	}
	for _, rung := range scale.Rungs {
		if rung.Letter == "" || len([]rune(rung.Letter)) > 8 || strings.ContainsRune(rung.Letter, 0) ||
			!finite(rung.MinPercent) || rung.MinPercent < 0 || rung.MinPercent > 100 || !finite(rung.GPAPoints) || rung.GPAPoints < 0 {
			return false
		}
	}
	return true
}
