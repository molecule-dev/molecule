package task

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestTaskPublicProjection(t *testing.T) {
	stamp := time.Date(2026, 12, 7, 0, 5, 0, 123000000, time.FixedZone("go-fixture-zone", 3600))
	row := database.Record{"id": "abc", "title": "Go task", "owner_id": "go-private-owner", "due_date": stamp,
		"priority": int32(2), "position": -1.25, "recurrence_rule": "Every 2 years", "is_completed": int64(1),
		"created_at": stamp, "updated_at": stamp, "completed_at": stamp}
	value, err := ToTask(row)
	if err != nil || value.Priority != 2 || value.Position != -1.25 || !value.Completed ||
		value.DueDate == nil || *value.DueDate != "2026-12-07" || value.Recurring == nil || *value.Recurring != "yearly" ||
		value.CompletedAt == nil || *value.CompletedAt != "2026-12-06T23:05:00.123Z" {
		t.Fatal("task projection did not preserve date, numeric, or recurring fields")
	}
	encoded, err := json.Marshal(value)
	if err != nil || strings.Contains(string(encoded), "go-private-owner") || !strings.Contains(string(encoded), `"description":null`) {
		t.Fatal("public task accidentally exposed an owner or omitted a nullable field")
	}
	row["position"], row["priority"], row["due_date"], row["recurrence_rule"] = "23.500", "2", "2026-12-07T22:00:00Z", "go-unrecognized"
	legacy, err := ToTask(row)
	if err != nil || legacy.Position != 23.5 || legacy.Priority != 4 || legacy.DueDate == nil || *legacy.DueDate != "2026-12-07" || legacy.Recurring != nil {
		t.Fatal("task projection did not preserve legacy numeric text or default fields")
	}
}
