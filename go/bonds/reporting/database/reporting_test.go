package reportdb

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/reporting"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestSQLiteReporting(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-reporting.db"))
	if err != nil {
		t.Fatal("could not open isolated SQLite reporting database")
	}
	verifyReporting(t, pool)
}

func TestPostgreSQLReporting(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open isolated PostgreSQL reporting database")
	}
	verifyReporting(t, pool)
}

func verifyReporting(t *testing.T, pool database.Pool) {
	t.Helper()
	t.Cleanup(func() { _ = pool.Close() })
	ctx := t.Context()
	_, err := pool.Exec(ctx, `CREATE TABLE go_sales (region TEXT, item TEXT, amount INTEGER, sold_at TIMESTAMPTZ)`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO go_sales (region, item, amount, sold_at) VALUES
		('=go-north', 'go-a', 8, '2026-12-05T23:30:00-02:00'),
		('=go-north', 'go-a', -3, '2026-12-06T20:00:00Z'),
		('go-south', 'go-b', 13, '2026-12-07T00:30:00Z'),
		('go-south', 'go-c', 5, '2026-12-07T23:59:59Z'),
		('go-other', 'go-d', NULL, NULL)`)
	if err != nil {
		t.Fatal(err)
	}
	config := Config{Pool: pool, AllowedTables: []string{"go_sales"}, TablePrefix: "go_report_", MaxRows: 8}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := reporting.GetProvider(registry); !errors.Is(err, reporting.ErrUnbonded) {
		t.Fatal("missing report provider did not fail clearly")
	}
	if err := reporting.SetProvider(registry, provider); err != nil || !reporting.HasProvider(registry) {
		t.Fatal("reporting provider did not bond")
	}
	limit := 1
	q := reporting.AggregateQuery{Table: "go_sales", Dimensions: []string{"region"}, Limit: &limit,
		Measures: []reporting.Measure{{Field: "amount", Function: reporting.Sum, Alias: "net"}, {Field: "item", Function: reporting.CountDistinct, Alias: "variety"}},
		Filters:  []reporting.Filter{{Field: "region", Operator: reporting.In, Value: []string{"=go-north", "go-south"}}, {Field: "amount", Operator: reporting.Between, Value: [2]int{-10, 20}}},
		Having:   []reporting.Filter{{Field: "net", Operator: reporting.AtLeast, Value: 5}},
		OrderBy:  []reporting.OrderBy{{Field: "net", Direction: reporting.Descending}}}
	aggregate, err := reporting.Aggregate(ctx, registry, q)
	if err != nil || aggregate.Total != 2 || len(aggregate.Rows) != 1 || aggregate.Rows[0]["region"] != "go-south" || fmt.Sprint(aggregate.Rows[0]["net"]) != "18" {
		t.Fatalf("grouped reporting did not preserve filtering, HAVING, totals and order: %+v %v", aggregate, err)
	}
	countQuery := reporting.AggregateQuery{Table: "go_sales", Measures: []reporting.Measure{{Field: "*", Function: reporting.Count}}}
	all, err := reporting.Aggregate(ctx, registry, countQuery)
	if err != nil || all.Total != 5 || len(all.Rows) != 1 || fmt.Sprint(all.Rows[0]["__count"]) != "5" {
		t.Fatalf("ungrouped totals or default count alias changed: %+v %v", all, err)
	}
	if _, pg := pool.(*postgresql.Pool); pg && all.Rows[0]["__count"] != "5" {
		t.Fatal("PostgreSQL bigint measure must use the same JSON string as node-postgres")
	}
	q.Limit = nil
	data, err := reporting.Export(ctx, registry, &q, reporting.CSV)
	if err != nil || string(data) != "region,net,variety\ngo-south,18,2\n'=go-north,5,1" {
		t.Fatalf("CSV order or spreadsheet literal safety changed: %q %v", data, err)
	}
	xlsx, err := reporting.Export(ctx, registry, q, reporting.XLSX)
	var workbook struct{ XMLName xml.Name }
	if err != nil || xml.Unmarshal(xlsx, &workbook) != nil || workbook.XMLName.Local != "Workbook" || !strings.Contains(string(xlsx), `ss:Name="Report"`) {
		t.Fatal("report spreadsheet export is not a Report workbook")
	}
	start := time.Date(2026, time.December, 6, 1, 30, 0, 0, time.UTC)
	end := time.Date(2026, time.December, 7, 0, 30, 0, 0, time.UTC)
	seriesQuery := reporting.TimeSeriesQuery{Table: "go_sales", DateField: "sold_at", Interval: reporting.Week,
		StartDate: &start, EndDate: &end, Measures: []reporting.Measure{{Field: "amount", Function: reporting.Average, Alias: "average"}}}
	series, err := reporting.TimeSeries(ctx, registry, seriesQuery)
	if err != nil || series.Interval != reporting.Week || len(series.Points) != 2 ||
		series.Points[0].Date != "2026-11-30T00:00:00.000Z" || series.Points[0].Values["average"] != 2.5 ||
		series.Points[1].Date != "2026-12-07T00:00:00.000Z" || series.Points[1].Values["average"] != 13 {
		t.Fatalf("time series did not group in UTC or respect both inclusive limits: %+v %v", series, err)
	}
	seriesQuery.Interval = "go-unknown"
	if _, err := reporting.TimeSeries(ctx, registry, seriesQuery); err == nil {
		t.Fatal("unknown calendar bucket was accepted")
	}
	notAllowed := q
	notAllowed.Table = "go_report_schedules"
	if _, err := reporting.Aggregate(ctx, registry, notAllowed); err == nil {
		t.Fatal("report read a table outside its configured sources")
	}
	verifySchedules(t, registry, provider, config, q)
	verifySharedScheduleDefaults(t, config)
	verifyQueryLimits(t, config, q, start, end)
}

func verifySharedScheduleDefaults(t *testing.T, config Config) {
	t.Helper()
	ctx := t.Context()
	config.TablePrefix = "go_shared_report_"
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.ListSchedules(ctx); err != nil {
		t.Fatal(err)
	}
	// The TypeScript provider relies on the database default for created_at.
	_, err = config.Pool.Exec(ctx, `INSERT INTO "go_shared_report_schedules"
		("id", "name", "query", "format", "schedule", "recipients") VALUES ($1, $2, $3, $4, $5, $6)`,
		"go-other-runtime", "Other runtime", `{"table":"go_sales","measures":[{"field":"*","function":"count"}]}`,
		"json", "* * * * *", nil)
	if err != nil {
		t.Fatal(err)
	}
	list, err := provider.ListSchedules(ctx)
	if err != nil || len(list) != 1 || list[0].ID != "go-other-runtime" || list[0].CreatedAt == nil ||
		list[0].LastRunAt != nil || list[0].Recipients == nil || len(list[0].Recipients) != 0 {
		t.Fatalf("schedule written using the shared schema lost its defaults: %+v %v", list, err)
	}
	result, err := provider.Export(ctx, list[0].Query, list[0].Format)
	if err != nil || !strings.Contains(string(result), `"__count":`) {
		t.Fatal("the other runtime's stored query could not be exported")
	}
}

func verifyQueryLimits(t *testing.T, config Config, query reporting.AggregateQuery, start, end time.Time) {
	t.Helper()
	config.MaxRows = 1
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	query.Limit = nil
	defaultResult, err := provider.Aggregate(t.Context(), query)
	if err != nil || defaultResult.Total != 2 || len(defaultResult.Rows) != 1 {
		t.Fatalf("default aggregate limit was ignored: %+v %v", defaultResult, err)
	}
	requestedLimit := 2
	query.Limit = &requestedLimit
	explicitResult, err := provider.Aggregate(t.Context(), query)
	if err != nil || explicitResult.Total != 2 || len(explicitResult.Rows) != 2 {
		t.Fatalf("explicit aggregate limit did not override the default: %+v %v", explicitResult, err)
	}
	requestedLimit = reportRowCeiling + 1
	if _, err := provider.Aggregate(t.Context(), query); err == nil {
		t.Fatal("aggregate accepted a limit beyond the safety ceiling")
	}
	seriesQuery := reporting.TimeSeriesQuery{Table: "go_sales", DateField: "sold_at", Interval: reporting.Week,
		StartDate: &start, EndDate: &end, Measures: []reporting.Measure{{Field: "amount", Function: reporting.Average}}}
	series, err := provider.TimeSeries(t.Context(), seriesQuery)
	if err != nil || len(series.Points) != 2 {
		t.Fatalf("aggregate default unexpectedly constrained the time series: %+v %v", series, err)
	}
}

func verifySchedules(t *testing.T, registry *bond.Registry, active *Provider, config Config, query reporting.AggregateQuery) {
	t.Helper()
	ctx := t.Context()
	if _, err := config.Pool.Exec(ctx, `CREATE TABLE go_report_schedules (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, query JSONB NOT NULL,
		format TEXT NOT NULL, schedule TEXT NOT NULL, recipients JSONB, created_at TIMESTAMPTZ
	)`); err != nil {
		t.Fatal(err)
	}
	id, err := reporting.Schedule(ctx, registry, reporting.ScheduledReport{
		Name: "go-weekly-sales", Query: query, Format: reporting.JSON, Schedule: "* * * * 1", Recipients: []string{"go-reports@example.invalid"},
	})
	if err != nil || id == "" {
		t.Fatalf("scheduling did not migrate the original table: %v", err)
	}
	second, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	listed, err := second.ListSchedules(ctx)
	if err != nil || len(listed) != 1 || listed[0].ID != id || listed[0].CreatedAt == nil || listed[0].LastRunAt != nil {
		t.Fatalf("fresh provider did not read the persisted schedule: %+v %v", listed, err)
	}
	now := time.Date(2026, time.December, 7, 12, 15, 0, 0, time.UTC)
	options := RunOptions{Now: now}
	firstKey := ""
	failed, err := second.RunDueReports(ctx, func(_ context.Context, delivery Delivery) error {
		firstKey = delivery.IdempotencyKey
		return errors.New("go-attempt-1")
	}, options)
	if err != nil || len(failed.Failed) != 1 || failed.Failed[0].Error != "go-attempt-1" || firstKey == "" {
		t.Fatalf("failed delivery was not reported and eligible for retry: %+v %v", failed, err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	settled := make(chan error, 1)
	go func() {
		result, err := active.RunDueReports(ctx, func(_ context.Context, delivery Delivery) error {
			close(started)
			<-release
			var output []database.Record
			if json.Unmarshal(delivery.Data, &output) != nil || len(output) != 2 || output[0]["region"] != "go-south" ||
				delivery.IdempotencyKey != firstKey || len(delivery.Recipients) != 1 || delivery.Recipients[0] != "go-reports@example.invalid" {
				return errors.New("retry lost the schedule's stable delivery data")
			}
			return nil
		}, options)
		if err == nil && (len(result.Delivered) != 1 || result.Delivered[0] != id) {
			err = fmt.Errorf("invalid report retry result: %+v", result)
		}
		settled <- err
	}()
	select {
	case <-started:
	case err := <-settled:
		t.Fatalf("retry exited before delivery: %v", err)
	case <-time.After(4 * time.Second):
		close(release)
		t.Fatal("retry never acquired the schedule")
	}
	colliding, err := second.RunDueReports(ctx, func(_ context.Context, _ Delivery) error {
		t.Error("same schedule was concurrently delivered twice")
		return nil
	}, options)
	close(release)
	if finish := <-settled; finish != nil {
		t.Fatal(finish)
	}
	if err != nil || len(colliding.Skipped) != 1 || colliding.Skipped[0] != id {
		t.Fatalf("contending process did not skip the active lease: %+v %v", colliding, err)
	}
	listed, err = second.ListSchedules(ctx)
	if err != nil || len(listed) != 1 || listed[0].LastRunAt == nil || !listed[0].LastRunAt.Equal(now) {
		t.Fatalf("schedule lost its last run timestamp: %+v %v", listed, err)
	}
	if due, err := IsScheduleDue(listed[0], now.Add(45*time.Second)); err != nil || due {
		t.Fatal("same-minute retry was due after a recorded success")
	}
	if err := reporting.CancelSchedule(ctx, registry, id); err != nil {
		t.Fatal(err)
	}
	if listed, err := second.ListSchedules(ctx); err != nil || len(listed) != 0 {
		t.Fatal("cancellation did not delete the schedule")
	}
}

func TestReportingCron(t *testing.T) {
	sunday := time.Date(2026, time.December, 6, 12, 25, 0, 0, time.UTC)
	for _, expr := range []string{"5/10 10-12 1 12 7", "10,25,45 12 6 12 1", "*/5 12 * * 0"} {
		if matches, err := CronMatches(expr, sunday); err != nil || !matches {
			t.Errorf("expected matching UTC expression %q: %v", expr, err)
		}
	}
	if match, err := CronMatches("*/5 12 * * 1", sunday); err != nil || match {
		t.Fatal("weekday condition matched Sunday unexpectedly")
	}
	if _, err := CronMatches("*/0 * * * *", sunday); err == nil {
		t.Fatal("invalid cron step was accepted")
	}
	values, err := ParseCronField("*/120,1-5/2,5", 0, 59)
	if err != nil || !maps.Equal(values, map[int]struct{}{0: {}, 1: {}, 3: {}, 5: {}}) {
		t.Fatalf("cron parser did not preserve numeric range, large step and list semantics: %v %v", values, err)
	}
	if _, err := ParseCronField("5-1", 0, 59); err == nil {
		t.Fatal("invalid cron field range was accepted")
	}
	if _, err := IsScheduleDue(StoredSchedule{LastRunAt: &sunday, ScheduledReport: reporting.ScheduledReport{Schedule: "invalid"}}, sunday); err == nil {
		t.Fatal("recent execution hid an invalid stored schedule")
	}
}
