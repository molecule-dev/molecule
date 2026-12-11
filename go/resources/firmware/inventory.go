package firmware

import (
	"context"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// SQLInventory connects firmware to the standard IoT device, fleet, and command tables.
// The application owns the schema and lifecycle of these shared tables.
type SQLInventory struct{}

func (SQLInventory) Targets(ctx context.Context, tx database.DataStore, owner string, devices []string, fleet *string) ([]string, error) {
	ids := make([]string, 0, len(devices))
	seen := make(map[string]bool)
	for _, id := range devices {
		id = strings.ToLower(id)
		if uuid.Valid(id) && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	const maximum = 10_000
	limit := maximum
	if fleet != nil {
		row, err := tx.FindOne(ctx, "fleets", []database.Condition{equal("id", *fleet), equal("owner_id", owner)})
		if err != nil {
			return nil, err
		}
		if row != nil {
			members, err := tx.FindMany(ctx, "fleet_memberships", database.FindOptions{Where: []database.Condition{equal("fleet_id", *fleet)},
				Limit: &limit, Select: []string{"device_id"}, Order: []database.Order{{Field: "device_id"}}})
			if err != nil {
				return nil, err
			}
			for _, member := range members {
				id := strings.ToLower(resourcewire.ID(member["device_id"]))
				if uuid.Valid(id) && !seen[id] && len(ids) < maximum {
					seen[id] = true
					ids = append(ids, id)
				}
			}
		}
	}
	if len(ids) == 0 {
		return []string{}, nil
	}
	rows, err := tx.FindMany(ctx, "iot_devices", database.FindOptions{Select: []string{"id"}, Limit: &limit,
		Where: []database.Condition{equal("owner_id", owner), {Field: "id", Operator: database.In, Value: ids}}})
	if err != nil {
		return nil, err
	}
	owned := make(map[string]bool, len(rows))
	for _, row := range rows {
		owned[strings.ToLower(resourcewire.ID(row["id"]))] = true
	}
	targets := make([]string, 0, len(rows))
	for _, id := range ids {
		if owned[id] {
			targets = append(targets, id)
		}
	}
	return targets, nil
}

func (SQLInventory) Enqueue(ctx context.Context, tx database.DataStore, device DeviceIdentity, command Command, now time.Time) (database.Record, error) {
	locked, err := tx.UpdateMany(ctx, "iot_devices", []database.Condition{equal("id", device.DeviceID), equal("owner_id", device.OwnerID)},
		database.Record{"id": device.DeviceID})
	if err != nil {
		return nil, err
	}
	if locked.Affected != 1 {
		return nil, ErrTargets
	}
	payload, err := resourcewire.JSONText(command, false)
	if err != nil {
		return nil, err
	}
	row, err := tx.Create(ctx, "device_commands", database.Record{"id": uuid.New(), "device_id": device.DeviceID, "command_type": "firmware_update",
		"payload": payload, "priority": "high", "status": "pending", "result": nil, "error_message": nil,
		"acknowledged_at": nil, "completed_at": nil, "created_at": now, "updated_at": now})
	return row.Data, err
}

func (SQLInventory) SetFirmware(ctx context.Context, tx database.DataStore, device DeviceIdentity, version string, now time.Time) error {
	result, err := tx.UpdateMany(ctx, "iot_devices", []database.Condition{equal("id", device.DeviceID), equal("owner_id", device.OwnerID)},
		database.Record{"firmware_version": version, "updated_at": now})
	if err == nil && result.Affected != 1 {
		return ErrTaskNotFound
	}
	return err
}
