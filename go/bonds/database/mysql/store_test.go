//go:build !js

package mysql

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

func TestMySQLDataStoreLive(t *testing.T) {
	ctx, pool := openLiveTestDatabase(t, nil)
	const records = "go-store-records"
	for _, ddl := range []string{
		"CREATE TABLE `" + records + "` (id VARCHAR(40) PRIMARY KEY, `display-name` VARCHAR(96) COLLATE utf8mb4_0900_as_cs NOT NULL, payload JSON, created_at DATETIME(6), photo BLOB)",
		"CREATE TABLE `go-store-ids` (id BIGINT AUTO_INCREMENT PRIMARY KEY, label VARCHAR(96) DEFAULT 'go-default')",
		"CREATE TABLE `go-store-joins` (left_id BIGINT, right_id BIGINT, PRIMARY KEY (left_id, right_id))",
	} {
		if _, err := pool.Exec(ctx, ddl); err != nil {
			t.Fatalf("create store fixture table: %T", err)
		}
	}
	store := pool.DataStore()
	const timestamp = "2026-12-09T18:20:15.123456+02:00"
	photo := []byte{0, 255, 63}
	input := database.Record{"display-name": "go-First_100%", "payload": map[string]any{"go-values": []int{1, 2}}, "created_at": timestamp, "photo": photo}
	first, err := store.Create(ctx, records, input)
	if err != nil || first.Affected != 1 || first.Data["display-name"] != "go-First_100%" || input["id"] != nil || input["created_at"] != timestamp {
		t.Fatalf("create and read a generated-ID row without mutating its input: %T, %+v", err, first)
	}
	var payload map[string][]int
	encoded, isJSON := first.Data["payload"].(json.RawMessage)
	createdAt, isTime := first.Data["created_at"].(time.Time)
	photoBytes, isBinary := first.Data["photo"].([]byte)
	if !isJSON || json.Unmarshal(encoded, &payload) != nil || len(payload["go-values"]) != 2 ||
		!isTime || createdAt.Format(time.RFC3339Nano) != "2026-12-09T16:20:15.123456Z" || !isBinary || !bytes.Equal(photoBytes, photo) {
		t.Fatalf("preserve JSON, UTC time, and binary values: %+v", first.Data)
	}
	id, ok := first.Data["id"].(string)
	if !ok || len(id) != 36 {
		t.Fatalf("generate a readable UUID for the text ID: %v", first.Data["id"])
	}
	second, err := store.Create(ctx, records, database.Record{"id": "go-explicit", "display-name": "go-firstX100Z"})
	if err != nil || second.Data["id"] != "go-explicit" {
		t.Fatalf("preserve the supplied ID: %T, %+v", err, second)
	}
	rows, err := store.FindMany(ctx, records, database.FindOptions{
		Where:  []database.Condition{{Field: "display-name", Operator: database.ContainsFold, Value: "FIRST_100%"}},
		Select: []string{"display-name", "payload"}, AsText: []string{"payload"},
	})
	if err != nil || len(rows) != 1 {
		t.Fatalf("match a case-folded literal pattern under a case-sensitive collation: %T, %v", err, rows)
	}
	if text, isText := rows[0]["payload"].(string); !isText || !json.Valid([]byte(text)) || len(rows[0]) != 2 {
		t.Fatalf("cast a projected JSON column to SQL text: %+v", rows[0])
	}
	rows, err = store.FindMany(ctx, records, database.FindOptions{
		Where: []database.Condition{{Field: "display-name", Operator: database.Like, Value: "GO-FIRST_100%"}},
		Order: []database.Order{{Field: "created_at", NullsLast: true}}, Offset: 1,
	})
	if err != nil || len(rows) != 1 || rows[0]["id"] != "go-explicit" {
		t.Fatalf("apply raw case-folded patterns, null sorting and offset: %T, %v", err, rows)
	}
	rows, err = store.FindMany(ctx, records, database.FindOptions{
		Order: []database.Order{{Field: "created_at", NullsFirst: true}},
	})
	if err != nil || len(rows) != 2 || rows[0]["id"] != "go-explicit" {
		t.Fatal("the database did not sort the null timestamp before the populated timestamp")
	}
	if _, err := store.FindMany(ctx, records, database.FindOptions{
		Order: []database.Order{{Field: "created_at", NullsFirst: true, NullsLast: true}},
	}); err == nil {
		t.Fatal("the database accepted conflicting null sort positions")
	}
	for _, entry := range []struct {
		operator database.Operator
		count    int64
	}{{database.In, 0}, {database.NotIn, 2}} {
		filter := []database.Condition{{Field: "id", Operator: entry.operator, Value: []string{}}}
		if count, err := store.Count(ctx, records, filter); err != nil || count != entry.count {
			t.Fatalf("apply empty membership semantics: %T, %v", err, count)
		}
	}
	for _, filter := range [][]database.Condition{nil, {{Field: "id", Operator: database.NotIn, Value: []string{}}}} {
		if _, err := store.DeleteMany(ctx, records, filter); err == nil {
			t.Fatal("accepted an unbounded bulk delete")
		}
	}
	if _, err := store.FindByID(ctx, records+"`", id); err == nil {
		t.Fatal("accepted a quote in a table identifier")
	}
	updated, err := store.UpdateByID(ctx, records, id, database.Record{"id": "go-renamed", "display-name": "go-Updated"})
	if err != nil || updated.Affected != 1 || updated.Data["id"] != "go-renamed" || updated.Data["display-name"] != "go-Updated" {
		t.Fatalf("update and read the row by its replacement ID: %T, %+v", err, updated)
	}
	unchanged, err := store.UpdateByID(ctx, records, "go-renamed", database.Record{"display-name": "go-Updated"})
	if err != nil || unchanged.Affected != 1 || unchanged.Data["id"] != "go-renamed" {
		t.Fatalf("report a matched row when its value stays the same: %T, %+v", err, unchanged)
	}
	auto, err := store.Create(ctx, "go-store-ids", nil)
	if err != nil || auto.Affected != 1 || auto.Data["label"] != "go-default" || auto.Data["id"] != int64(1) {
		t.Fatalf("return a database-generated integer ID with its defaults: %T, %+v", err, auto)
	}
	join, err := store.Create(ctx, "go-store-joins", database.Record{"left_id": 1, "right_id": 2})
	if err != nil || join.Affected != 1 || join.Data != nil {
		t.Fatalf("insert a composite-key row without inventing an id: %T, %+v", err, join)
	}
	abort := errors.New("go-test rollback")
	err = store.(database.TransactionalDataStore).WithinTransaction(ctx, func(ctx context.Context, transactionStore database.DataStore) error {
		deleted, err := transactionStore.DeleteByID(ctx, records, "go-renamed")
		if err != nil || deleted.Affected != 1 {
			t.Fatalf("delete in the active transaction: %T, %+v", err, deleted)
		}
		if value, err := transactionStore.FindByID(ctx, records, "go-renamed"); err != nil || value != nil {
			t.Fatalf("read the deletion in the active transaction: %T, %v", err, value)
		}
		return abort
	})
	if !errors.Is(err, abort) {
		t.Fatalf("return the rollback error: %T", err)
	}
	if value, err := store.FindByID(ctx, records, "go-renamed"); err != nil || value == nil {
		t.Fatalf("retain the rolled-back row: %T, %v", err, value)
	}
}

func TestMySQLLiveTypedWireAndIdentifiers(t *testing.T) {
	ctx, pool := openLiveTestDatabase(t, nil)
	const table = "go-wire-fixture"
	if _, err := pool.Exec(ctx, "CREATE TABLE ?? (id BIGINT PRIMARY KEY, enabled BOOLEAN, ordinal TINYINT, payload JSON)", table); err != nil {
		t.Fatal("could not create a table through a bound identifier")
	}
	if _, err := pool.Exec(ctx, "INSERT INTO ?? VALUES (?, ?, ?, ?)", table, 1, true, 1,
		map[string]any{"go-values": []int{1, 2}}); err != nil {
		t.Fatal("prepared statement did not accept typed JSON and boolean values")
	}
	if _, err := pool.Exec(ctx, "INSERT INTO ?? VALUES ($1, 0, 0, NULL)", table, 2); !errors.Is(err, ErrBind) {
		t.Fatal("mixed placeholder styles were accepted")
	}
	if _, err := pool.Exec(ctx, "INSERT INTO ?? VALUES (?, NULL, ?, ?)", table, 2, 0, []string{"go-array"}); err != nil {
		t.Fatal("could not bind a JSON array with a nullable boolean")
	}
	rows, err := pool.Query(ctx, "SELECT id, enabled, ordinal, payload FROM ?? WHERE id = ?", table, 1)
	if err != nil || len(rows.Values) != 1 || len(rows.Fields) != 4 || rows.Fields[0].DataTypeID != 8 ||
		rows.Fields[1].DataTypeID != 1 || rows.Fields[2].DataTypeID != 1 || rows.Fields[3].DataTypeID != 245 {
		t.Fatal("the pool did not preserve MySQL field types")
	}
	store := pool.DataStore()
	first, err := store.FindByID(ctx, table, 1)
	if err != nil || first["enabled"] != true || first["ordinal"] != int64(1) {
		t.Fatal("the store confused a boolean with an ordinary tiny integer")
	}
	second, err := store.FindByID(ctx, table, 2)
	if err != nil || second["enabled"] != nil || second["ordinal"] != int64(0) {
		t.Fatal("the store changed a nullable boolean or ordinary integer")
	}
	updated, err := store.UpdateByID(ctx, table, 1, database.Record{"enabled": false})
	if err != nil || updated.Affected != 1 || updated.Data["enabled"] != false {
		t.Fatal("the store did not normalize the updated boolean")
	}
	projection, err := store.FindOne(ctx, table, []database.Condition{{Field: "id", Operator: database.Equal, Value: 1}})
	if err != nil || projection["enabled"] != false || projection["ordinal"] != int64(1) {
		t.Fatal("individual store reads did not preserve the normalized type")
	}
	text, err := store.FindMany(ctx, table, database.FindOptions{Select: []string{"enabled"}, AsText: []string{"enabled"},
		Where: []database.Condition{{Field: "id", Operator: database.Equal, Value: 1}}})
	if err != nil || len(text) != 1 || text[0]["enabled"] != "0" {
		t.Fatal("an explicit text projection was converted back to boolean")
	}
}
