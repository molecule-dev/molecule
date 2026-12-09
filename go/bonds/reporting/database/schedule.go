package reportdb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/reporting"
)

const deliveryLease = 15 * time.Minute

type StoredSchedule struct {
	ID        string     `json:"id"`
	CreatedAt *time.Time `json:"createdAt"`
	LastRunAt *time.Time `json:"lastRunAt"`
	reporting.ScheduledReport
}

type Delivery struct {
	Schedule   StoredSchedule
	Data       []byte
	Recipients []string
	Format     reporting.ExportFormat
	// IdempotencyKey is stable for each schedule and due UTC minute. A callback
	// can use it to deduplicate delivery if a process dies before recording it.
	IdempotencyKey string
}

type Deliver func(context.Context, Delivery) error

type RunOptions struct {
	Now   time.Time
	IsDue func(StoredSchedule, time.Time) (bool, error)
}

type FailedSchedule struct {
	ID    string `json:"id"`
	Error string `json:"error"`
}

type RunResult struct {
	Delivered []string         `json:"delivered"`
	Skipped   []string         `json:"skipped"`
	Failed    []FailedSchedule `json:"failed"`
}

func IsScheduleDue(schedule StoredSchedule, now time.Time) (bool, error) {
	due, err := CronMatches(schedule.Schedule, now)
	if err != nil || !due {
		return false, err
	}
	return schedule.LastRunAt == nil || !sameMinute(*schedule.LastRunAt, now), nil
}

func sameMinute(left, right time.Time) bool {
	return left.UTC().Truncate(time.Minute).Equal(right.UTC().Truncate(time.Minute))
}

func (p *Provider) ensureSchedules(ctx context.Context) error {
	p.initMu.Lock()
	defer p.initMu.Unlock()
	if p.schemaReady {
		return nil
	}
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Close()
	_, err = tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS `+p.schedules+` (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, query JSONB NOT NULL,
		format TEXT NOT NULL, schedule TEXT NOT NULL, recipients JSONB,
		created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP, last_run_at TIMESTAMPTZ,
		lease_until TIMESTAMPTZ, lease_token TEXT
	)`)
	if err != nil {
		return err
	}
	inspector, ok := tx.(database.SchemaInspector)
	if !ok {
		return errors.New("reporting: database must support schedule schema inspection")
	}
	columns, err := inspector.TableColumns(ctx, p.scheduleName)
	if err != nil {
		return err
	}
	for _, column := range []struct{ name, columnType string }{
		{"last_run_at", "TIMESTAMPTZ"}, {"lease_until", "TIMESTAMPTZ"}, {"lease_token", "TEXT"},
	} {
		if !slices.Contains(columns, column.name) {
			if _, err := tx.Exec(ctx, `ALTER TABLE `+p.schedules+` ADD COLUMN `+column.name+" "+column.columnType); err != nil {
				return err
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	p.schemaReady = true
	return nil
}

func (p *Provider) Schedule(ctx context.Context, report reporting.ScheduledReport) (string, error) {
	if strings.TrimSpace(report.Name) == "" || strings.TrimSpace(report.Schedule) == "" || len(report.Schedule) > 256 || !validFormat(report.Format) {
		return "", errors.New("reporting: a name, schedule and supported export format are required")
	}
	switch query := normalizeQuery(report.Query).(type) {
	case reporting.AggregateQuery:
		if _, _, err := p.aggregateSQL(query); err != nil {
			return "", err
		}
	case reporting.TimeSeriesQuery:
		if _, err := p.timeSeriesSQL(query); err != nil {
			return "", err
		}
	default:
		return "", errors.New("reporting: a scheduled report query is required")
	}
	query, err := json.Marshal(report.Query)
	if err != nil {
		return "", err
	}
	recipients, err := json.Marshal(report.Recipients)
	if err != nil {
		return "", err
	}
	if err := p.ensureSchedules(ctx); err != nil {
		return "", err
	}
	newID, err := uuid.NewRandom()
	if err != nil {
		return "", err
	}
	id := newID.String()
	_, err = p.pool.Exec(ctx, `INSERT INTO `+p.schedules+` (id, name, query, format, schedule, recipients, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`, id, report.Name, string(query), string(report.Format), report.Schedule, string(recipients), time.Now().UTC())
	if err != nil {
		return "", err
	}
	return id, nil
}

func (p *Provider) CancelSchedule(ctx context.Context, id string) error {
	if err := p.ensureSchedules(ctx); err != nil {
		return err
	}
	_, err := p.pool.Exec(ctx, `DELETE FROM `+p.schedules+` WHERE id = $1`, id)
	return err
}

func (p *Provider) ListSchedules(ctx context.Context) ([]StoredSchedule, error) {
	if err := p.ensureSchedules(ctx); err != nil {
		return nil, err
	}
	rows, err := p.pool.Query(ctx, `SELECT id, name, query, format, schedule, recipients, created_at, last_run_at FROM `+p.schedules+` ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	schedules := make([]StoredSchedule, 0, len(rows.Values))
	for _, row := range rows.Values {
		recipients := []string{}
		_ = decodeColumn(row[5], &recipients)
		if recipients == nil {
			recipients = []string{}
		}
		schedule := StoredSchedule{ID: fmt.Sprint(row[0]), ScheduledReport: reporting.ScheduledReport{
			Name: fmt.Sprint(row[1]), Query: decodeQuery(row[2]), Format: reporting.ExportFormat(fmt.Sprint(row[3])),
			Schedule: fmt.Sprint(row[4]), Recipients: recipients,
		}}
		if created, err := asTime(row[6]); err == nil {
			utc := created.UTC()
			schedule.CreatedAt = &utc
		}
		if lastRun, err := asTime(row[7]); err == nil {
			utc := lastRun.UTC()
			schedule.LastRunAt = &utc
		}
		schedules = append(schedules, schedule)
	}
	return schedules, nil
}

func decodeQuery(value any) reporting.Query {
	var shape map[string]json.RawMessage
	if decodeColumn(value, &shape) != nil {
		return reporting.AggregateQuery{}
	}
	if _, timeSeries := shape["dateField"]; timeSeries {
		var result reporting.TimeSeriesQuery
		if decodeColumn(value, &result) == nil {
			return result
		}
	} else {
		var result reporting.AggregateQuery
		if decodeColumn(value, &result) == nil {
			return result
		}
	}
	return reporting.AggregateQuery{}
}

func decodeColumn(value, target any) error {
	var raw []byte
	switch item := value.(type) {
	case string:
		raw = []byte(item)
	case []byte:
		raw = item
	default:
		var err error
		raw, err = json.Marshal(item)
		if err != nil {
			return err
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	return decoder.Decode(target)
}

func (p *Provider) RunDueReports(ctx context.Context, deliver Deliver, options RunOptions) (RunResult, error) {
	result := RunResult{Delivered: []string{}, Skipped: []string{}, Failed: []FailedSchedule{}}
	if deliver == nil {
		return result, errors.New("reporting: a delivery callback is required")
	}
	if options.Now.IsZero() {
		options.Now = time.Now()
	}
	now := options.Now.UTC()
	if options.IsDue == nil {
		options.IsDue = IsScheduleDue
	}
	schedules, err := p.ListSchedules(ctx)
	if err != nil {
		return result, err
	}
	for _, schedule := range schedules {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		due, err := options.IsDue(schedule, now)
		delivered := false
		if err == nil && due {
			delivered, err = p.runSchedule(ctx, schedule, now, deliver)
		}
		switch {
		case err != nil:
			result.Failed = append(result.Failed, FailedSchedule{ID: schedule.ID, Error: err.Error()})
		case delivered:
			result.Delivered = append(result.Delivered, schedule.ID)
		default:
			result.Skipped = append(result.Skipped, schedule.ID)
		}
	}
	return result, nil
}

func (p *Provider) runSchedule(ctx context.Context, schedule StoredSchedule, now time.Time, deliver Deliver) (bool, error) {
	leaseID, err := uuid.NewRandom()
	if err != nil {
		return false, err
	}
	minute := now.Truncate(time.Minute)
	claimTime := time.Now().UTC()
	stamp := func(expression string) string { return database.TimestampExpression(p.pool, expression) }
	claim := `UPDATE ` + p.schedules + ` SET lease_token = $1, lease_until = $2
		WHERE id = $3 AND (lease_until IS NULL OR ` + stamp("lease_until") + ` <= ` + stamp("$4") + `)
		AND (last_run_at IS NULL OR ` + stamp("last_run_at") + ` < ` + stamp("$5") + `)`
	claimed, err := p.pool.Exec(ctx, claim, leaseID.String(), claimTime.Add(deliveryLease), schedule.ID, claimTime, minute)
	if err != nil || claimed == 0 {
		return false, err
	}
	work, cancel := context.WithTimeout(ctx, deliveryLease)
	defer cancel()
	data, err := p.Export(work, schedule.Query, schedule.Format)
	if err == nil {
		err = deliver(work, Delivery{Schedule: schedule, Data: data, Recipients: schedule.Recipients,
			Format: schedule.Format, IdempotencyKey: schedule.ID + "/" + minute.Format(time.RFC3339)})
	}
	cleanup, finish := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer finish()
	if err != nil {
		_, releaseErr := p.pool.Exec(cleanup, `UPDATE `+p.schedules+` SET lease_until = NULL, lease_token = NULL WHERE id = $1 AND lease_token = $2`, schedule.ID, leaseID.String())
		return false, errors.Join(err, releaseErr)
	}
	changed, err := p.pool.Exec(cleanup, `UPDATE `+p.schedules+` SET last_run_at = $1, lease_until = NULL, lease_token = NULL WHERE id = $2 AND lease_token = $3`, now, schedule.ID, leaseID.String())
	if err != nil {
		return false, err
	}
	if changed != 1 {
		return false, errors.New("reporting: report delivery could not be recorded")
	}
	return true, nil
}
