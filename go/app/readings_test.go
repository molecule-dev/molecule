package app

import (
	"encoding/json"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/readings"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestSQLiteReadingsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-readings.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite readings fixture")
	}
	readingsHTTP(t, pool)
}

func TestPostgreSQLReadingsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL readings fixture")
	}
	readingsHTTP(t, pool)
}

func readingsHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/readings"
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceReadings}})
	owner, ownerID := f.signup("go-readings-owner")
	alien, otherID := f.signup("go-readings-foreign")
	f.call(401, "GET", root, "", "")
	f.call(401, "POST", root+"/bulk", "", `{"readings":[{"sensor_id":"go-temp","metric":"go-check","value":1}]}`)
	if rejected := f.call(400, "POST", root+"/bulk", "", `{"readings":[]}`); !strings.Contains(rejected.Body.String(), `"field":"readings"`) {
		t.Fatal("invalid readings body did not return its validation error before authorization")
	}
	if rejected := f.call(400, "GET", root+"?granularity=go-invalid", "", ""); !strings.Contains(rejected.Body.String(), `"field":"granularity"`) {
		t.Fatal("invalid readings query did not return its validation error before authorization")
	}
	if response := f.call(400, "POST", root, owner, `{"sensor_id":"go-temp","metric":"go-value"}`); !strings.Contains(response.Body.String(), `"field":"value"`) {
		t.Fatal("missing reading value did not identify its validation field")
	}
	invalid := f.call(400, "POST", root, owner, `{"sensor_id":"","metric":null,"value":"5","unit":{},"recorded_at":25,"metadata":null}`).Body.Bytes()
	var failure struct {
		Error  string             `json:"error"`
		Issues []validation.Issue `json:"errors"`
	}
	expectedIssues := []validation.Issue{
		{Field: "sensor_id", Message: "Too small: expected string to have >=1 characters", Code: "too_small"},
		{Field: "metric", Message: "Invalid input: expected string, received null", Code: "invalid_type"},
		{Field: "value", Message: "Invalid input: expected number, received string", Code: "invalid_type"},
		{Field: "unit", Message: "Invalid input: expected string, received object", Code: "invalid_type"},
		{Field: "recorded_at", Message: "Invalid input: expected string, received number", Code: "invalid_type"},
		{Field: "metadata", Message: "Invalid input: expected record, received null", Code: "invalid_type"},
	}
	if json.Unmarshal(invalid, &failure) != nil || failure.Error != "Validation failed" || !slices.Equal(failure.Issues, expectedIssues) {
		t.Fatalf("wire validation changed its errors: %s", invalid)
	}
	f.call(400, "POST", root, owner, `{"sensor_id":"go-temp","metric":"go-value","value":3.1,"recorded_at":"go-invalid"}`)
	f.call(400, "POST", root, owner, `{"sensor_id":"go-temp","metric":"go-value","value":3.1,"metadata":null}`)
	badBulk := f.call(400, "POST", root+"/bulk", owner, `{"readings":[{"sensor_id":"go-temp","metric":"go-check","value":900},`+
		`{"sensor_id":"","metric":"go-check","value":1}]}`).Body.String()
	if !strings.Contains(badBulk, `"field":"readings.1.sensor_id"`) {
		t.Fatal("bulk validation did not name the rejected reading and field")
	}
	if response := f.call(200, "GET", root, owner, ""); response.Body.String() != "[]" {
		t.Fatal("invalid bulk ingestion persisted part of the batch")
	}
	var row readings.Row
	result := f.call(201, "POST", root, owner, `{"owner_id":"`+otherID+`","sensor_id":"go-temp","metric":"go-check",`+
		`"value":11,"unit":"go-C","recorded_at":"2025-03-30T03:29:59.25+03:00","metadata":{"source":"go-synthetic"}}`)
	if json.Unmarshal(result.Body.Bytes(), &row) != nil || !isID(row.ID) || row.OwnerID != ownerID || row.RecordedAt != "2025-03-30T00:29:59.250Z" ||
		row.Value != 11 || row.Unit == nil || *row.Unit != "go-C" || row.Metadata["source"] != "go-synthetic" {
		t.Fatal("ingestion did not preserve owner scope, timestamp, value, or metadata")
	}
	bulk := f.call(201, "POST", root+"/bulk", owner, `{"readings":[`+
		`{"sensor_id":"go-temp","metric":"go-check","value":-3,"recorded_at":"2025-03-30T00:27:00Z"},`+
		`{"sensor_id":"go-temp","metric":"go-check","value":21,"recorded_at":"2025-03-30T00:30:00Z"},`+
		`{"sensor_id":"go-humidity","metric":"go-check","value":2,"recorded_at":"2025-03-30T00:28:00Z"},`+
		`{"sensor_id":"go-temp","metric":"go-old","value":5,"recorded_at":"1969-12-31T23:59:59Z"}]}`)
	if bulk.Body.String() != `{"inserted":4}` {
		t.Fatal("bulk ingestion did not return its inserted count")
	}
	f.call(201, "POST", root, alien, `{"sensor_id":"go-temp","metric":"go-check","value":1000,"recorded_at":"2025-03-30T00:27:00Z"}`)
	query := url.Values{"sensor_id": {"go-temp"}, "metric": {"go-check"}, "from": {"2025-03-30T03:27:00+03:00"}, "to": {"2025-03-30T00:30:00Z"}}
	var points []readings.Point
	result = f.call(200, "GET", root+"?"+query.Encode(), owner, "")
	if json.Unmarshal(result.Body.Bytes(), &points) != nil || len(points) != 3 || points[0].Value != -3 || points[1].Value != 11 || points[2].Value != 21 ||
		strings.Contains(result.Body.String(), "owner_id") || strings.Contains(result.Body.String(), "metadata") {
		t.Fatal("raw inclusive filters did not retain scope, ordering, or the public point shape")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?"+query.Encode(), alien, "").Body.Bytes(), &points) != nil || len(points) != 1 || points[0].Value != 1000 {
		t.Fatal("raw reading query mixed owners")
	}
	query.Set("limit", "0x2")
	if json.Unmarshal(f.call(200, "GET", root+"?"+query.Encode(), owner, "").Body.Bytes(), &points) != nil || len(points) != 2 {
		t.Fatal("query did not apply the public numeric limit coercion")
	}
	query.Del("limit")
	badQuery := f.call(400, "GET", root+"?metric=go-check&metric=go-other&limit=1.5&granularity=year", owner, "").Body.String()
	for _, field := range []string{"metric", "limit", "granularity"} {
		if !strings.Contains(badQuery, `"field":"`+field+`"`) {
			t.Fatalf("query validation omitted the %s issue", field)
		}
	}
	query.Set("granularity", "5min")
	var buckets []readings.Aggregate
	if json.Unmarshal(f.call(200, "GET", root+"?"+query.Encode(), owner, "").Body.Bytes(), &buckets) != nil ||
		len(buckets) != 2 || buckets[0].BucketAt != "2025-03-30T00:25:00.000Z" || buckets[0].Count != 2 ||
		buckets[0].Min != -3 || buckets[0].Max != 11 || buckets[0].Sum != 8 || buckets[0].Average != 4 ||
		buckets[1].BucketAt != "2025-03-30T00:30:00.000Z" || buckets[1].Count != 1 || buckets[1].Average != 21 {
		t.Fatal("five-minute UTC buckets changed boundaries, statistics, or owner filtering")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?metric=go-check&granularity=hour&limit=1", owner, "").Body.Bytes(), &buckets) != nil ||
		len(buckets) != 1 || buckets[0].BucketAt != "2025-03-30T00:00:00.000Z" || buckets[0].SensorID != "go-humidity" {
		t.Fatal("hourly grouping did not separate sensors or apply the result limit")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?metric=go-old&granularity=day", owner, "").Body.Bytes(), &buckets) != nil ||
		len(buckets) != 1 || buckets[0].BucketAt != "1969-12-31T00:00:00.000Z" {
		t.Fatal("negative Unix timestamps were not floored to the correct UTC day")
	}
	f.call(400, "GET", root+"?granularity=year", owner, "")
	f.call(400, "GET", root+"?granularity=", owner, "")
	f.call(400, "GET", root+"?limit=10001", owner, "")
	f.call(400, "GET", root+"?limit=1.25", owner, "")
	f.call(400, "GET", root+"?from=go-invalid", owner, "")
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	service, err := readings.New(store, pool, nil)
	if err != nil {
		t.Fatal("could not initialize the native readings service")
	}
	if count, err := service.Count(t.Context(), ownerID); err != nil || count != 5 {
		t.Fatal("reading count included another owner or lost part of the batch")
	}
}
