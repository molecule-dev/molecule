package grade

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type Totals struct {
	EarnedPoints   float64
	PossiblePoints float64
	GradeCount     int
}

func (t *Totals) add(grade Grade) {
	t.EarnedPoints += grade.ScorePoints
	t.PossiblePoints += grade.MaxPoints
	t.GradeCount++
}

func BucketByKey(grades []Grade, keyOf func(Grade) string) map[string]Totals {
	buckets := make(map[string]Totals)
	for _, grade := range grades {
		key := keyOf(grade)
		current := buckets[key]
		current.add(grade)
		buckets[key] = current
	}
	return buckets
}

func (c *Catalog) CourseAverage(ctx context.Context, actor, enrollmentID string, scale *Scale) (Average, error) {
	if !uuid.Valid(actor) {
		return Average{}, ErrForbidden
	}
	if !uuid.Valid(enrollmentID) {
		return Average{}, ErrNoGrades
	}
	where := []database.Condition{eq("enrollmentId", enrollmentID)}
	one := 1
	first, err := c.store.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &one,
		Order: []database.Order{{Field: "postedAt", Chronological: true}, {Field: "id"}}})
	if err != nil {
		return Average{}, err
	}
	if len(first) == 0 {
		return Average{}, ErrNoGrades
	}
	owner := fromRow(first[0])
	if actor != owner.UserID && !c.admin(ctx, actor) {
		return Average{}, ErrForbidden
	}
	// Older grade tables may contain inconsistent denormalized enrollment keys.
	where = append(where, eq("userId", owner.UserID), eq("courseId", owner.CourseID))
	rows, err := c.store.FindMany(ctx, table, database.FindOptions{Where: where})
	if err != nil {
		return Average{}, err
	}
	if len(rows) == 0 {
		return Average{}, ErrNoGrades
	}
	var totals Totals
	for _, row := range rows {
		totals.add(fromRow(row))
	}
	if !finite(totals.EarnedPoints) || !finite(totals.PossiblePoints) {
		return Average{}, ErrNumeric
	}
	percent := Percent(totals.EarnedPoints, totals.PossiblePoints)
	var letter *string
	if percent != nil {
		letter = ResolveLetter(*percent, scale)
	}
	return Average{EnrollmentID: enrollmentID, UserID: owner.UserID, CourseID: owner.CourseID, Percent: percent, Letter: letter,
		EarnedPoints: totals.EarnedPoints, PossiblePoints: totals.PossiblePoints, GradeCount: totals.GradeCount}, nil
}

type courseTotals struct {
	Totals
	EnrollmentID string
}

func (c *Catalog) userTotals(ctx context.Context, actor, target string) ([]string, map[string]courseTotals, error) {
	if !uuid.Valid(actor) || actor != target && !c.admin(ctx, actor) {
		return nil, nil, ErrForbidden
	}
	if !uuid.Valid(target) {
		return nil, nil, ErrNoGrades
	}
	rows, err := c.store.FindMany(ctx, table, database.FindOptions{Where: []database.Condition{eq("userId", target)},
		Order: []database.Order{{Field: "postedAt", Chronological: true}, {Field: "id"}}})
	if err != nil {
		return nil, nil, err
	}
	if len(rows) == 0 {
		return nil, nil, ErrNoGrades
	}
	keys := make([]string, 0)
	totals := make(map[string]courseTotals)
	for _, row := range rows {
		grade := fromRow(row)
		total, exists := totals[grade.CourseID]
		if !exists {
			keys = append(keys, grade.CourseID)
			total.EnrollmentID = grade.EnrollmentID
		}
		total.add(grade)
		totals[grade.CourseID] = total
	}
	return keys, totals, nil
}

func (c *Catalog) transcript(ctx context.Context, actor, target string, scale *Scale) (Transcript, int, error) {
	keys, totals, err := c.userTotals(ctx, actor, target)
	if err != nil {
		return Transcript{}, 0, err
	}
	result := Transcript{UserID: target, Lines: make([]TranscriptLine, 0, len(keys))}
	var mean float64
	var count int
	for _, key := range keys {
		total := totals[key]
		line := TranscriptLine{CourseID: key, EnrollmentID: total.EnrollmentID, GradeCount: total.GradeCount,
			Percent: Percent(total.EarnedPoints, total.PossiblePoints)}
		if line.Percent != nil {
			if rung, found := ResolveRung(*line.Percent, scale); found {
				line.Letter = &rung.Letter
				count++
				mean += (rung.GPAPoints - mean) / float64(count)
			}
		}
		result.Lines = append(result.Lines, line)
	}
	if count > 0 {
		result.GPA = &mean
	}
	return result, count, nil
}

func (c *Catalog) Transcript(ctx context.Context, actor, target string, scale *Scale) (Transcript, error) {
	result, _, err := c.transcript(ctx, actor, target, scale)
	return result, err
}

func (c *Catalog) GPA(ctx context.Context, actor, target string, scale *Scale) (GPA, error) {
	result, count, err := c.transcript(ctx, actor, target, scale)
	if err != nil {
		return GPA{}, err
	}
	if result.GPA == nil {
		return GPA{}, ErrNoGrades
	}
	return GPA{UserID: target, Value: *result.GPA, CourseCount: count}, nil
}
