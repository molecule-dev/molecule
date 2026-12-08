package roomtype_test

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/resources/roomtype"
)

func TestRoomTypeSerializationAndValidation(t *testing.T) {
	room := roomtype.FromRow(database.Record{
		"id": "go-room", "propertyId": "go-hotel", "name": "Go suite", "description": "",
		"amenities": json.RawMessage(`["go-safe",false,2,"go-wifi"]`), "photos": `not JSON`,
		"metadata": `{}`, "capacity": int32(2), "totalUnits": int64(1), "currency": "EUR", "active": true,
	})
	if room.ID != "go-room" || !reflect.DeepEqual(room.Amenities, []string{"go-safe", "go-wifi"}) || !reflect.DeepEqual(room.Photos, []string{}) || room.Metadata == nil || len(*room.Metadata) != 0 {
		t.Fatalf("room type row lost its public JSON fallbacks: %+v", room)
	}
	for _, value := range []any{nil, "", `bad JSON`, `[]`, `null`, `false`} {
		if roomtype.ParseMetadata(value) != nil {
			t.Fatal("a non-object was accepted as room metadata")
		}
	}
	for _, item := range []struct {
		input string
		err   error
	}{
		{`{"propertyId":"go-hotel","name":"Go suite","currency":"EUR","capacity":2,"baseRateCents":0,"totalUnits":0}`, nil},
		{`{"propertyId":"go-hotel","capacity":0,"baseRateCents":-1,"totalUnits":-1}`, roomtype.ErrFields},
		{`{"propertyId":"go-hotel","name":"Go suite","currency":"EUR","capacity":0,"baseRateCents":-1,"totalUnits":-1}`, roomtype.ErrCapacity},
		{`{"propertyId":"go-hotel","name":"Go suite","currency":"EUR","capacity":2,"baseRateCents":-1,"totalUnits":-1}`, roomtype.ErrRate},
		{`{"propertyId":"go-hotel","name":"Go suite","currency":"EUR","capacity":2,"baseRateCents":0,"totalUnits":-1}`, roomtype.ErrUnits},
	} {
		var input roomtype.Create
		if err := json.Unmarshal([]byte(item.input), &input); err != nil {
			t.Fatal(err)
		}
		if err := roomtype.ValidateCreateInput(input); !errors.Is(err, item.err) {
			t.Fatalf("room validation priority differed: %v, expected %v", err, item.err)
		}
	}
}
