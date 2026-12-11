package meeting

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func openMeetingFixture(t *testing.T) (database.Pool, database.TransactionalDataStore) {
	t.Helper()
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "meeting.sqlite"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	for _, stmt := range []string{
		`CREATE TABLE "meetings" (
			"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL, "title" VARCHAR(255) NOT NULL,
			"description" TEXT, "status" VARCHAR(20) NOT NULL DEFAULT 'scheduled' CHECK ("status" IN ('scheduled','in_progress','completed','cancelled')),
			"scheduled_at" TIMESTAMPTZ, "started_at" TIMESTAMPTZ, "ended_at" TIMESTAMPTZ,
			"duration_seconds" INTEGER NOT NULL DEFAULT 0 CHECK ("duration_seconds" >= 0), "recording_url" TEXT,
			"transcript" TEXT, "summary" TEXT, "attendees" JSONB NOT NULL DEFAULT '[]',
			"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE TABLE "meeting_action_items" (
			"id" UUID PRIMARY KEY NOT NULL, "meeting_id" UUID NOT NULL REFERENCES "meetings" ("id") ON DELETE CASCADE,
			"description" TEXT NOT NULL, "assignee" VARCHAR(255), "due_date" DATE,
			"is_completed" BOOLEAN NOT NULL DEFAULT FALSE, "source_excerpt" TEXT,
			"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
		)`,
	} {
		if _, err := pool.Exec(t.Context(), stmt); err != nil {
			t.Fatalf("create schema: %v", err)
		}
	}
	return pool, pool.(database.Stores).DataStore().(database.TransactionalDataStore)
}

func TestMeetingValidationDecodersAndStatuses(t *testing.T) {
	for _, s := range []Status{Scheduled, InProgress, Completed, Cancelled} {
		if !s.Valid() {
			t.Errorf("Status(%q).Valid() = false", s)
		}
	}
	if Status("unknown").Valid() {
		t.Fatal("unknown status should be invalid")
	}

	created, issues := DecodeCreate(json.RawMessage(`{"title":"Sprint","description":null,"scheduled_at":"2026-12-08T10:00","attendees":[{"name":"Alice","email":"alice@example.test"},{"name":"Bob"}],"ignored":1}`))
	if len(issues) != 0 || created.Title != "Sprint" || len(created.Attendees) != 2 || created.Attendees[0].Email != "alice@example.test" || created.Attendees[1].Email != "" {
		t.Fatalf("DecodeCreate valid: %+v issues=%+v", created, issues)
	}
	if _, issues := DecodeCreate(json.RawMessage(`{"title":"","description":false,"attendees":[{"name":"","email":"bad"}]}`)); len(issues) != 4 {
		t.Fatalf("DecodeCreate invalid issues = %+v, want 4", issues)
	}
	if _, issues := DecodeCreate(json.RawMessage(`null`)); len(issues) != 1 || issues[0].Code != "invalid_type" {
		t.Fatalf("DecodeCreate null issues = %+v", issues)
	}

	updated, issues := DecodeUpdate(json.RawMessage(`{"status":"completed","ended_at":null,"recording_url":"https://example.test/rec.mp4","attendees":[]}`))
	if len(issues) != 0 || !updated.Status.Set || *updated.Status.Value != Completed || !updated.EndedAt.Set || updated.EndedAt.Value != nil || !updated.Attendees.Set || len(*updated.Attendees.Value) != 0 {
		t.Fatalf("DecodeUpdate valid: %+v issues=%+v", updated, issues)
	}
	if _, issues := DecodeUpdate(json.RawMessage(`{"status":"nope","recording_url":"not-a-url"}`)); len(issues) != 2 {
		t.Fatalf("DecodeUpdate invalid issues = %+v, want 2", issues)
	}

	createAct, issues := DecodeCreateAction(json.RawMessage(`{"description":"Ship fix","assignee":null,"due_date":"2026-12-12","is_completed":true}`))
	if len(issues) != 0 || !createAct.Description.Set || *createAct.Description.Value != "Ship fix" || createAct.IsCompleted.Set {
		t.Fatalf("DecodeCreateAction: %+v issues=%+v", createAct, issues)
	}
	if _, issues := DecodeCreateAction(json.RawMessage(`{}`)); len(issues) != 1 || issues[0].Field != "description" {
		t.Fatalf("DecodeCreateAction missing desc = %+v", issues)
	}

	updateAct, issues := DecodeUpdateAction(json.RawMessage(`{"is_completed":true,"due_date":null}`))
	if len(issues) != 0 || !updateAct.IsCompleted.Set || !*updateAct.IsCompleted.Value || !updateAct.DueDate.Set || updateAct.DueDate.Value != nil {
		t.Fatalf("DecodeUpdateAction valid: %+v issues=%+v", updateAct, issues)
	}
	if _, issues := DecodeUpdateAction(json.RawMessage(`{"is_completed":"yes"}`)); len(issues) != 1 || issues[0].Field != "is_completed" {
		t.Fatalf("DecodeUpdateAction invalid bool = %+v", issues)
	}
}

func TestMeetingLifecycleDurationAndActions(t *testing.T) {
	pool, store := openMeetingFixture(t)
	now := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	svc := New(store, func() time.Time {
		now = now.Add(time.Second)
		return now
	})
	owner, other := uuid.New(), uuid.New()

	// Create scheduled & ad-hoc meetings
	sched1 := "2026-12-08T10:00:00+02:00"
	sched2 := "2026-12-08T14:00"
	desc := "Kickoff notes"
	m1, err := svc.Create(t.Context(), strings.ToUpper(owner), Create{
		Title:       "Planning",
		Description: &desc,
		ScheduledAt: &sched1,
		Attendees:   []Attendee{{Name: "Alice", Email: "alice@example.test"}},
	})
	if err != nil || m1.OwnerID != owner || m1.Status != Scheduled || m1.ScheduledAt == nil || *m1.ScheduledAt != "2026-12-08T08:00:00.000Z" || m1.DurationSeconds != 0 {
		t.Fatalf("Create scheduled: %+v %v", m1, err)
	}
	m2, err := svc.Create(t.Context(), owner, Create{Title: "Standup", ScheduledAt: &sched2})
	if err != nil || m2.Status != Scheduled {
		t.Fatalf("Create local scheduled: %+v %v", m2, err)
	}
	mUnsched, err := svc.Create(t.Context(), owner, Create{Title: "Ad-hoc"})
	if err != nil || mUnsched.Status != Completed || mUnsched.ScheduledAt != nil || mUnsched.Attendees == nil {
		t.Fatalf("Create unscheduled: %+v %v", mUnsched, err)
	}

	// List: NULLS FIRST ordering, status filter, unknown status, count-only limit=0, invalid pagination
	page, err := svc.List(t.Context(), owner, "", 1, 10)
	if err != nil || page.Total != 3 || len(page.Data) != 3 ||
		page.Data[0].ID != mUnsched.ID || page.Data[1].ID != m2.ID || page.Data[2].ID != m1.ID {
		t.Fatalf("List order: %+v %v", page, err)
	}
	countOnly, err := svc.List(t.Context(), owner, Scheduled, 2, 0)
	if err != nil || countOnly.Total != 2 || len(countOnly.Data) != 0 {
		t.Fatalf("count-only List: %+v %v", countOnly, err)
	}
	if empty, err := svc.List(t.Context(), owner, Status("bogus"), 1, 10); err != nil || empty.Total != 0 || len(empty.Data) != 0 {
		t.Fatalf("unknown status List: %+v %v", empty, err)
	}
	if _, err := svc.List(t.Context(), owner, "", 0, 10); !errors.Is(err, ErrInput) {
		t.Fatalf("page=0 error = %v, want ErrInput", err)
	}

	// IDOR + uppercase UUID reads
	if _, err := svc.Read(t.Context(), other, m1.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-owner Read = %v", err)
	}
	if got, err := svc.Read(t.Context(), strings.ToUpper(owner), strings.ToUpper(m1.ID)); err != nil || got.ID != m1.ID {
		t.Fatalf("uppercase Read = (%+v, %v)", got, err)
	}

	// Update: duration computation at millisecond precision, reversed/equal/cleared timestamps, recording_url validation
	badRec, _ := DecodeUpdate(json.RawMessage(`{"recording_url":"javascript:alert(1)"}`))
	if _, err := svc.Update(t.Context(), owner, m1.ID, badRec); !errors.Is(err, ErrInput) {
		t.Fatalf("unsafe recording_url = %v, want ErrInput", err)
	}
	patch1, _ := DecodeUpdate(json.RawMessage(`{"started_at":"2026-12-08T08:00:00.001900Z","ended_at":"2026-12-08T08:00:00.501100Z","status":"completed","description":null}`))
	u1, err := svc.Update(t.Context(), owner, strings.ToUpper(m1.ID), patch1)
	if err != nil || u1.DurationSeconds != 1 || u1.Status != Completed || u1.Description != nil {
		t.Fatalf("Update millisecond precision: %+v %v", u1, err)
	}
	// Earlier end does not overwrite measured duration
	patchEarlier, _ := DecodeUpdate(json.RawMessage(`{"ended_at":"2026-12-08T07:00:00Z"}`))
	u2, err := svc.Update(t.Context(), owner, m1.ID, patchEarlier)
	if err != nil || u2.DurationSeconds != 1 {
		t.Fatalf("Update earlier end: %+v %v", u2, err)
	}
	// Clearing start while updating end falls back to existing start for duration (JS nullish-coalescing parity)
	patchClearStart, _ := DecodeUpdate(json.RawMessage(`{"started_at":null,"ended_at":"2026-12-08T08:00:02.001Z"}`))
	u3, err := svc.Update(t.Context(), owner, m1.ID, patchClearStart)
	if err != nil || u3.StartedAt != nil || u3.DurationSeconds != 2 {
		t.Fatalf("Update clear start: %+v %v", u3, err)
	}

	// Action items: create with TZ timestamp preserves calendar day, list, update, cross-meeting isolation, delete
	actIn, _ := DecodeCreateAction(json.RawMessage(`{"description":"Follow up","assignee":"Alice","due_date":"2026-12-15T23:00:00-05:00","source_excerpt":"agreed"}`))
	act, err := svc.CreateAction(t.Context(), owner, strings.ToUpper(m1.ID), actIn)
	if err != nil || act.MeetingID != m1.ID || act.IsCompleted || act.DueDate == nil || *act.DueDate != "2026-12-15" {
		t.Fatalf("CreateAction: %+v %v", act, err)
	}
	if _, err := svc.ListActions(t.Context(), other, m1.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-owner ListActions = %v", err)
	}
	acts, err := svc.ListActions(t.Context(), owner, strings.ToUpper(m1.ID))
	if err != nil || len(acts) != 1 || acts[0].ID != act.ID {
		t.Fatalf("ListActions: %+v %v", acts, err)
	}
	actPatch, _ := DecodeUpdateAction(json.RawMessage(`{"is_completed":true,"assignee":null,"due_date":null}`))
	if _, err := svc.UpdateAction(t.Context(), owner, m2.ID, act.ID, actPatch); !errors.Is(err, ErrItem) {
		t.Fatalf("wrong meeting UpdateAction = %v, want ErrItem", err)
	}
	actUpdated, err := svc.UpdateAction(t.Context(), owner, strings.ToUpper(m1.ID), strings.ToUpper(act.ID), actPatch)
	if err != nil || !actUpdated.IsCompleted || actUpdated.Assignee != nil || actUpdated.DueDate != nil || actUpdated.SourceExcerpt == nil {
		t.Fatalf("UpdateAction: %+v %v", actUpdated, err)
	}
	if err := svc.DeleteAction(t.Context(), owner, m2.ID, act.ID); !errors.Is(err, ErrItem) {
		t.Fatalf("wrong meeting DeleteAction = %v, want ErrItem", err)
	}
	if err := svc.DeleteAction(t.Context(), owner, strings.ToUpper(m1.ID), strings.ToUpper(act.ID)); err != nil {
		t.Fatalf("DeleteAction: %v", err)
	}
	if err := svc.DeleteAction(t.Context(), owner, m1.ID, act.ID); !errors.Is(err, ErrItem) {
		t.Fatalf("double DeleteAction = %v, want ErrItem", err)
	}

	// Delete meeting cascades to remaining action items
	if _, err := svc.CreateAction(t.Context(), owner, m1.ID, actIn); err != nil {
		t.Fatalf("seed cascade action: %v", err)
	}
	if err := svc.Delete(t.Context(), other, m1.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-owner Delete = %v", err)
	}
	if err := svc.Delete(t.Context(), owner, strings.ToUpper(m1.ID)); err != nil {
		t.Fatalf("Delete meeting: %v", err)
	}
	rows, err := pool.Query(t.Context(), `SELECT "id" FROM "meeting_action_items" WHERE "meeting_id" = $1`, m1.ID)
	if err != nil || len(rows.Values) != 0 {
		t.Fatalf("child action items survived Delete: %+v %v", rows.Values, err)
	}
}
