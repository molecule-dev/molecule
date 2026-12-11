package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/booking"
)

func TestSQLiteBookingHTTP(t *testing.T) {
	path := filepath.Join(t.TempDir(), "go-bookings.sqlite")
	bookingHTTP(t, func() (database.Pool, error) { return sqlite.Open(t.Context(), path) })
}

func TestPostgreSQLBookingHTTP(t *testing.T) {
	dsn := dbtest.PostgreSQLURL(t)
	bookingHTTP(t, func() (database.Pool, error) { return postgresql.Open(t.Context(), dsn) })
}

func bookingHTTP(t *testing.T, open func() (database.Pool, error)) {
	const root = "/api/bookings"
	start := func() resourceFixture {
		t.Helper()
		pool, err := open()
		if err != nil {
			t.Fatal("could not initialize booking test database")
		}
		return newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceBooking}})
	}
	primary, secondary := start(), start()
	owner, ownerID := primary.signup("go-booking-owner")
	foreign, foreignID := secondary.signup("go-booking-foreign")
	checkError := func(response *httptest.ResponseRecorder, suffix string) {
		t.Helper()
		var value httpmiddleware.ErrorBody
		if json.Unmarshal(response.Body.Bytes(), &value) != nil || value.Error == "" || value.ErrorKey != "booking.error."+suffix {
			t.Fatal("booking error did not contain its translation key")
		}
	}
	read := func(response *httptest.ResponseRecorder) booking.Booking {
		t.Helper()
		var value booking.Booking
		if json.Unmarshal(response.Body.Bytes(), &value) != nil || !isID(value.ID) || value.CreatedAt == "" || value.UpdatedAt == "" {
			t.Fatal("booking did not contain its wire identity and timestamps")
		}
		return value
	}
	const availability = root + "/availability/go-room/go-east"
	checkError(primary.call(401, "GET", availability, "", ""), "unauthorized")
	checkError(primary.call(400, "GET", availability, owner, ""), "dateRequired")
	checkError(primary.call(400, "POST", root, owner, `{"duration":10}`), "fieldsRequired")
	checkError(primary.call(400, "POST", root, owner,
		`{"resourceType":"go-room","resourceId":"go-east","startTime":"2026-12-08","duration":0}`), "invalidDuration")
	checkError(primary.call(400, "POST", root, owner,
		`{"resourceType":"go-room","resourceId":"go-east","startTime":"garbage","duration":30}`), "invalidDate")

	first := read(primary.call(201, "POST", root, owner,
		`{"userId":"`+foreignID+`","status":"confirmed","resourceType":"go-room","resourceId":"go-east",`+
			`"startTime":"2026-12-08T01:30:00+02:00","duration":570,"notes":"go-late","metadata":{"topic":"go-shift"}}`))
	if first.StartTime != "2026-12-07T23:30:00.000Z" || first.EndTime != "2026-12-08T09:00:00.000Z" ||
		first.UserID != ownerID || first.Status != booking.Pending || first.Notes != "go-late" || first.Metadata == nil {
		t.Fatal("booking did not preserve the UTC wire contract and trusted ownership")
	}
	var slots []booking.Slot
	if json.Unmarshal(secondary.call(200, "GET", availability+"?date=2026-12-08", foreign, "").Body.Bytes(), &slots) != nil ||
		len(slots) != 12 || slots[0].Available || !slots[1].Available || slots[0].StartTime != "2026-12-08T08:00:00.000Z" {
		t.Fatal("cross-midnight reservation did not block the overlapping hours")
	}
	checkError(secondary.call(409, "POST", root, foreign,
		`{"resourceType":"go-room","resourceId":"go-east","startTime":"2026-12-08T08:59:59Z","duration":1}`), "conflict")
	adjacent := read(secondary.call(201, "POST", root, foreign,
		`{"resourceType":"go-room","resourceId":"go-east","startTime":"2026-12-08T09:00:00Z","duration":30,"metadata":{}}`))
	if adjacent.Metadata == nil || len(*adjacent.Metadata) != 0 {
		t.Fatal("empty booking metadata did not survive the database")
	}
	path := root + "/" + first.ID
	checkError(secondary.call(403, "GET", path, foreign, ""), "forbidden")
	checkError(secondary.call(403, "POST", path+"/cancel", foreign, ""), "forbidden")
	checkError(primary.call(404, "GET", root+"/go-unknown", owner, ""), "notFound")
	checkError(primary.call(409, "POST", path+"/complete", owner, ""), "cannotComplete")
	checkError(primary.call(400, "PUT", path+"/reschedule", owner, "{}"), "startTimeRequired")
	checkError(primary.call(409, "PUT", path+"/reschedule", owner, `{"startTime":"2026-12-08T09:00:00Z"}`), "conflict")
	confirm := read(primary.call(200, "POST", path+"/confirm", owner, ""))
	if confirm.Status != booking.Confirmed {
		t.Fatal("confirmed booking did not return its new state")
	}
	moved := read(primary.call(200, "PUT", path+"/reschedule", owner, `{"startTime":"2026-12-08T11:00:00Z"}`))
	if moved.Duration != first.Duration || moved.Status != booking.Confirmed || moved.EndTime != "2026-12-08T20:30:00.000Z" {
		t.Fatal("reschedule changed unrelated fields or miscomputed duration")
	}
	var page booking.Page
	list := primary.call(200, "GET", root+"?status=confirmed&from=2026-12-08&to=2026-12-09&limit=1&page=1", owner, "")
	if json.Unmarshal(list.Body.Bytes(), &page) != nil || page.Total != 1 || page.Page != 1 || page.Limit != 1 ||
		len(page.Data) != 1 || page.Data[0].ID != first.ID {
		t.Fatal("booking filter or pagination crossed the owner boundary")
	}
	cancelled := read(primary.call(200, "POST", path+"/cancel", owner, `{"reason":"go-changed-plans"}`))
	if cancelled.Status != booking.Cancelled || cancelled.Metadata == nil || (*cancelled.Metadata)["topic"] != "go-shift" ||
		(*cancelled.Metadata)["cancellationReason"] != "go-changed-plans" {
		t.Fatal("cancellation lost existing metadata or failed to persist the reason")
	}
	checkError(primary.call(409, "PUT", path+"/reschedule", owner, `{"startTime":"2026-12-08T12:00:00Z"}`), "cannotReschedule")
	checkError(primary.call(409, "POST", path+"/cancel", owner, ""), "cannotCancel")
	adjacentPath := root + "/" + adjacent.ID
	secondary.call(200, "POST", adjacentPath+"/confirm", foreign, "")
	if completed := read(secondary.call(200, "POST", adjacentPath+"/complete", foreign, "")); completed.Status != booking.Completed {
		t.Fatal("complete did not persist a valid transition")
	}

	const body = `{"resourceType":"go-room","resourceId":"go-east","startTime":"2026-12-08T12:00:00Z","duration":30}`
	codes := make(chan int, 2)
	gate := make(chan struct{})
	attempt := func(runtime *Application, token string) {
		<-gate
		request := httptest.NewRequest(http.MethodPost, root, strings.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+token)
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		runtime.ServeHTTP(response, request)
		codes <- response.Code
	}
	go attempt(primary.runtime, owner)
	go attempt(secondary.runtime, foreign)
	close(gate)
	left, right := <-codes, <-codes
	if min(left, right) != http.StatusCreated || max(left, right) != http.StatusConflict {
		t.Fatalf("concurrent bookings returned HTTP %d and %d, want one creation and one conflict", left, right)
	}
}
