package firmware

import (
	"context"
	"math"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func rolloutFromRow(row database.Record) Rollout {
	targets, _ := resourcewire.DecodeJSON[[]string](row["device_ids"])
	if targets == nil {
		targets = []string{}
	}
	return Rollout{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.ID(row["owner_id"]),
		FirmwareID: resourcewire.ID(row["firmware_id"]), FleetID: resourcewire.OptionalID(row["fleet_id"]), DeviceIDs: targets,
		Strategy: Strategy(asText(row, "strategy")), Status: RolloutStatus(asText(row, "status")), TargetCount: number(row["target_count"]),
		CompletedCount: number(row["completed_count"]), FailedCount: number(row["failed_count"]), ProgressPercent: number(row["progress_percent"]),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

func (s *Service) ListRollouts(ctx context.Context, owner string, input ListOptions) ([]Rollout, error) {
	if !uuid.Valid(owner) {
		return nil, ErrNotFound
	}
	limit, offset, err := pagination(input)
	if err != nil {
		return nil, err
	}
	where := []database.Condition{equal("owner_id", owner)}
	if input.FirmwareID != "" {
		if !uuid.Valid(input.FirmwareID) {
			return []Rollout{}, nil
		}
		where = append(where, equal("firmware_id", strings.ToLower(input.FirmwareID)))
	}
	if input.Status != "" {
		if !rolloutStatus(RolloutStatus(input.Status)) {
			return nil, &FieldError{Field: "status"}
		}
		where = append(where, equal("status", input.Status))
	}
	rows, err := s.store.FindMany(ctx, rollouts, database.FindOptions{Where: where, Limit: &limit, Offset: offset,
		Order: []database.Order{{Field: "created_at", Chronological: true, Descending: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Rollout, 0, len(rows))
	for _, row := range rows {
		result = append(result, rolloutFromRow(row))
	}
	return result, nil
}

func (s *Service) CreateRollout(ctx context.Context, owner string, input CreateRollout) (Rollout, error) {
	if !validOwned(owner, input.FirmwareID) {
		return Rollout{}, ErrNotFound
	}
	input.FirmwareID = strings.ToLower(input.FirmwareID)
	if input.Strategy == "" {
		input.Strategy = Immediate
	}
	if !strategy(input.Strategy) {
		return Rollout{}, &FieldError{Field: "strategy"}
	}
	if len(input.DeviceIDs) > 10_000 {
		return Rollout{}, &FieldError{Field: "targets"}
	}
	if input.FleetID != nil {
		if uuid.Valid(*input.FleetID) {
			fleet := strings.ToLower(*input.FleetID)
			input.FleetID = &fleet
		} else {
			// The published database service ignores fleet references that cannot
			// be UUIDs. Explicit devices still go through ownership checks.
			input.FleetID = nil
		}
	}
	var result Rollout
	var version Version
	commands := make(map[string]database.Record)
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := tx.UpdateMany(ctx, versions, []database.Condition{equal("id", input.FirmwareID), equal("owner_id", owner)},
			database.Record{"id": input.FirmwareID})
		if err != nil {
			return err
		}
		if locked.Affected != 1 {
			return ErrNotFound
		}
		version, err = readVersion(ctx, tx, owner, input.FirmwareID)
		if err != nil {
			return err
		}
		if version.Status != Published {
			return ErrNotPublished
		}
		if s.inventory == nil {
			return ErrTargets
		}
		eligible, err := s.inventory.Targets(ctx, tx, owner, input.DeviceIDs, input.FleetID)
		if err != nil {
			return err
		}
		targets := make([]string, 0, len(eligible))
		seen := make(map[string]bool, len(eligible))
		for _, id := range eligible {
			id = strings.ToLower(id)
			if uuid.Valid(id) && !seen[id] {
				targets = append(targets, id)
				seen[id] = true
			}
		}
		if len(targets) == 0 || len(targets) > 10_000 {
			return ErrTargets
		}
		targetData, err := resourcewire.JSONText(targets, false)
		if err != nil {
			return err
		}
		var fleetValue any
		if input.FleetID != nil {
			fleetValue = *input.FleetID
		}
		now, rolloutID := s.clock().UTC(), uuid.New()
		record, err := tx.Create(ctx, rollouts, database.Record{"id": rolloutID, "owner_id": owner, "firmware_id": input.FirmwareID,
			"fleet_id": fleetValue, "device_ids": targetData, "strategy": input.Strategy, "status": Active, "target_count": len(targets),
			"completed_count": 0, "failed_count": 0, "progress_percent": 0, "created_at": now, "updated_at": now})
		if err != nil {
			return err
		}
		result = rolloutFromRow(record.Data)
		command := Command{FirmwareID: version.ID, Version: version.Version, DownloadURL: version.DownloadURL, Checksum: version.Checksum, RolloutID: rolloutID}
		// Acquire device locks in a stable order across concurrent rollouts.
		order := slices.Clone(targets)
		slices.Sort(order)
		for _, device := range order {
			if _, err := tx.Create(ctx, tasks, database.Record{"id": uuid.New(), "rollout_id": rolloutID,
				"firmware_id": version.ID, "device_id": device, "status": Pending, "created_at": now, "updated_at": now}); err != nil {
				return err
			}
			queued, err := s.inventory.Enqueue(ctx, tx, DeviceIdentity{OwnerID: owner, DeviceID: device}, command, now)
			if err != nil {
				return err
			}
			commands[device] = queued
		}
		return nil
	})
	if err != nil {
		return Rollout{}, err
	}
	if s.publisher != nil {
		for _, device := range result.DeviceIDs {
			_ = s.publisher.Broadcast(ctx, "firmware:"+device, "rollout", map[string]any{"firmware": version, "rollout_id": result.ID})
			_ = s.publisher.Broadcast(ctx, "commands:"+device, "command", map[string]any{"command": commands[device]})
		}
	}
	return result, nil
}

func (s *Service) RecordStatus(ctx context.Context, device DeviceIdentity, rolloutID string, input StatusInput) error {
	if s.inventory == nil || !validOwned(device.OwnerID, rolloutID) || !uuid.Valid(device.DeviceID) {
		return ErrTaskNotFound
	}
	rolloutID = strings.ToLower(rolloutID)
	device.DeviceID = strings.ToLower(device.DeviceID)
	if !taskStatus(input.Status) {
		return &FieldError{Field: "status"}
	}
	if input.ErrorMessage != nil && !text(*input.ErrorMessage) {
		return &FieldError{Field: "error_message"}
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope := []database.Condition{equal("id", rolloutID), equal("owner_id", device.OwnerID)}
		locked, err := tx.UpdateMany(ctx, rollouts, scope, database.Record{"id": rolloutID})
		if err != nil {
			return err
		}
		if locked.Affected != 1 {
			return ErrTaskNotFound
		}
		row, err := tx.FindOne(ctx, rollouts, scope)
		if err != nil {
			return err
		}
		if row == nil {
			return ErrTaskNotFound
		}
		task, err := tx.FindOne(ctx, tasks, []database.Condition{equal("rollout_id", rolloutID), equal("device_id", device.DeviceID)})
		if err != nil {
			return err
		}
		firmwareID := resourcewire.ID(row["firmware_id"])
		if task == nil || resourcewire.ID(task["firmware_id"]) != firmwareID {
			return ErrTaskNotFound
		}
		owned, err := s.inventory.Targets(ctx, tx, device.OwnerID, []string{device.DeviceID}, nil)
		if err != nil {
			return err
		}
		if !slices.Contains(owned, device.DeviceID) {
			return ErrTaskNotFound
		}
		previous := TaskStatus(asText(task, "status"))
		// A confirmed install survives delayed reports. A device can still
		// report a successful retry after its earlier failure.
		if previous == Completed || previous == Failed && input.Status != Completed {
			return nil
		}
		now := s.clock().UTC()
		if input.Status == Completed {
			firmware, err := readVersion(ctx, tx, device.OwnerID, firmwareID)
			if err != nil {
				return err
			}
			if err := s.inventory.SetFirmware(ctx, tx, device, firmware.Version, now); err != nil {
				return err
			}
		}
		var errMsg any
		if input.ErrorMessage != nil {
			errMsg = *input.ErrorMessage
		}
		values := database.Record{"status": input.Status, "error_message": errMsg, "updated_at": now}
		if input.Status.terminal() {
			values["completed_at"] = task["completed_at"]
			if values["completed_at"] == nil {
				values["completed_at"] = now
			}
		} else {
			values["completed_at"] = nil
		}
		if _, err := tx.UpdateByID(ctx, tasks, resourcewire.ID(task["id"]), values); err != nil {
			return err
		}
		completed, err := tx.Count(ctx, tasks, []database.Condition{equal("rollout_id", rolloutID), equal("status", Completed)})
		if err != nil {
			return err
		}
		failed, err := tx.Count(ctx, tasks, []database.Condition{equal("rollout_id", rolloutID), equal("status", Failed)})
		if err != nil {
			return err
		}
		target, done := number(row["target_count"]), completed+failed
		progress := int64(100)
		if target > 0 {
			progress = min(100, int64(math.Round(float64(done)*100/float64(target))))
		}
		status := Active
		if RolloutStatus(asText(row, "status")) == Canceled {
			status = Canceled
		} else if done >= target {
			status = RolloutCompleted
			if failed > 0 {
				status = RolloutFailed
			}
		}
		update := database.Record{"completed_count": completed, "failed_count": failed, "progress_percent": progress, "updated_at": now, "status": status}
		_, err = tx.UpdateMany(ctx, rollouts, scope, update)
		return err
	})
}
