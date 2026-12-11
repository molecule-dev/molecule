package firmware

import (
	"context"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const versions = "firmware_versions"
const rollouts = "firmware_rollouts"
const tasks = "firmware_update_tasks"

type Service struct {
	store     database.TransactionalDataStore
	inventory Inventory
	publisher realtime.Publisher
	clock     func() time.Time
}

func New(store database.TransactionalDataStore, inventory Inventory, publisher realtime.Publisher, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, &FieldError{Field: "database"}
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, inventory, publisher, clock}, nil
}

func (size *Size) UnmarshalJSON(data []byte) error {
	value := string(data)
	if len(data) != 0 && data[0] == '"' {
		if err := json.Unmarshal(data, &value); err != nil {
			return &FieldError{Field: "file_size"}
		}
	}
	amount := validation.QueryNumber(value)
	if amount < 0 || amount > (1<<53)-1 || amount != math.Trunc(amount) {
		return &FieldError{Field: "file_size"}
	}
	*size = Size(amount)
	return nil
}

func equal(key string, value any) database.Condition {
	return database.Condition{Field: key, Operator: database.Equal, Value: value}
}

func validOwned(owner, id string) bool { return uuid.Valid(owner) && uuid.Valid(id) }

func number(value any) int64 {
	switch n := value.(type) {
	case int64:
		return n
	case int32:
		return int64(n)
	case int16:
		return int64(n)
	case int8:
		return int64(n)
	case int:
		return int64(n)
	case uint64:
		if n <= math.MaxInt64 {
			return int64(n)
		}
		return 0
	case uint32:
		return int64(n)
	case uint:
		return int64(n)
	case float64:
		return int64(n)
	case json.Number:
		if parsed, err := n.Int64(); err == nil {
			return parsed
		}
		return 0
	case string:
		if parsed, err := strconv.ParseInt(n, 10, 64); err == nil {
			return parsed
		}
		return 0
	default:
		return 0
	}
}

func asText(row database.Record, key string) string {
	value, _ := row[key].(string)
	return value
}

func versionFromRow(row database.Record) Version {
	return Version{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.ID(row["owner_id"]), Version: asText(row, "version"),
		DeviceType: asText(row, "device_type"), ReleaseNotes: asText(row, "release_notes"), DownloadURL: resourcewire.OptionalString(row["download_url"]),
		Checksum: resourcewire.OptionalString(row["checksum"]), FileSize: number(row["file_size"]), Status: VersionStatus(asText(row, "status")),
		ReleasedAt: resourcewire.OptionalTime(row["released_at"]), CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

func readVersion(ctx context.Context, store database.DataStore, owner, id string) (Version, error) {
	if !validOwned(owner, id) {
		return Version{}, ErrNotFound
	}
	row, err := store.FindOne(ctx, versions, []database.Condition{equal("id", strings.ToLower(id)), equal("owner_id", owner)})
	if row == nil && err == nil {
		err = ErrNotFound
	}
	return versionFromRow(row), err
}

func (s *Service) ReadVersion(ctx context.Context, owner, id string) (Version, error) {
	return readVersion(ctx, s.store, owner, id)
}

func (s *Service) ListVersions(ctx context.Context, owner string, input ListOptions) ([]Version, error) {
	if !uuid.Valid(owner) {
		return nil, ErrNotFound
	}
	limit, offset, err := pagination(input)
	if err != nil {
		return nil, err
	}
	where := []database.Condition{equal("owner_id", owner)}
	if input.DeviceType != "" {
		if !releaseName(input.DeviceType) {
			return nil, &FieldError{Field: "device_type"}
		}
		where = append(where, equal("device_type", input.DeviceType))
	}
	if input.Status != "" {
		if !versionStatus(VersionStatus(input.Status)) {
			return nil, &FieldError{Field: "status"}
		}
		where = append(where, equal("status", input.Status))
	}
	rows, err := s.store.FindMany(ctx, versions, database.FindOptions{Where: where, Limit: &limit, Offset: offset,
		Order: []database.Order{{Field: "created_at", Chronological: true, Descending: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Version, 0, len(rows))
	for _, row := range rows {
		result = append(result, versionFromRow(row))
	}
	return result, nil
}

func versionFields(input VersionInput) (database.Record, error) {
	values := make(database.Record)
	if input.ReleaseNotes != nil {
		if !text(*input.ReleaseNotes) {
			return nil, &FieldError{Field: "release_notes"}
		}
		values["release_notes"] = *input.ReleaseNotes
	}
	if input.DownloadURL.Set || input.DownloadURL.Value != nil {
		if input.DownloadURL.Value != nil {
			if !validURL(*input.DownloadURL.Value) {
				return nil, &FieldError{Field: "download_url"}
			}
			values["download_url"] = *input.DownloadURL.Value
		} else {
			values["download_url"] = nil
		}
	}
	if input.Checksum.Set || input.Checksum.Value != nil {
		if input.Checksum.Value != nil {
			if len(*input.Checksum.Value) > 4096 || !text(*input.Checksum.Value) {
				return nil, &FieldError{Field: "checksum"}
			}
			values["checksum"] = *input.Checksum.Value
		} else {
			values["checksum"] = nil
		}
	}
	if input.FileSize != nil {
		if *input.FileSize < 0 || *input.FileSize > (1<<53)-1 {
			return nil, &FieldError{Field: "file_size"}
		}
		values["file_size"] = int64(*input.FileSize)
	}
	return values, nil
}

func (s *Service) CreateVersion(ctx context.Context, owner string, input CreateVersion) (Version, error) {
	if !uuid.Valid(owner) {
		return Version{}, ErrNotFound
	}
	if !releaseName(input.Version) {
		return Version{}, &FieldError{Field: "version"}
	}
	if !releaseName(input.DeviceType) {
		return Version{}, &FieldError{Field: "device_type"}
	}
	values, err := versionFields(input.VersionInput)
	if err != nil {
		return Version{}, err
	}
	now := s.clock().UTC()
	if _, ok := values["release_notes"]; !ok {
		values["release_notes"] = ""
	}
	if _, ok := values["download_url"]; !ok {
		values["download_url"] = nil
	}
	if _, ok := values["checksum"]; !ok {
		values["checksum"] = nil
	}
	if _, ok := values["file_size"]; !ok {
		values["file_size"] = int64(0)
	}
	values["released_at"] = nil
	values["id"], values["owner_id"], values["version"], values["device_type"] = uuid.New(), owner, input.Version, input.DeviceType
	values["status"], values["created_at"], values["updated_at"] = Draft, now, now
	row, err := s.store.Create(ctx, versions, values)
	return versionFromRow(row.Data), err
}

func (s *Service) UpdateVersion(ctx context.Context, owner, id string, input UpdateVersion) (Version, error) {
	values, err := versionFields(input.VersionInput)
	if err != nil {
		return Version{}, err
	}
	if input.Status != nil {
		if !versionStatus(*input.Status) {
			return Version{}, &FieldError{Field: "status"}
		}
		values["status"] = *input.Status
	}
	return s.updateVersion(ctx, owner, id, values, false)
}

func (s *Service) PublishVersion(ctx context.Context, owner, id string) (Version, error) {
	return s.updateVersion(ctx, owner, id, database.Record{"status": Published}, true)
}

func (s *Service) updateVersion(ctx context.Context, owner, id string, values database.Record, publish bool) (Version, error) {
	if !validOwned(owner, id) {
		return Version{}, ErrNotFound
	}
	id = strings.ToLower(id)
	var result Version
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		mutation, err := tx.UpdateMany(ctx, versions, []database.Condition{equal("id", id), equal("owner_id", owner)}, database.Record{"id": id})
		if err != nil {
			return err
		}
		if mutation.Affected == 0 {
			return ErrNotFound
		}
		now := s.clock().UTC()
		values["updated_at"] = now
		if publish {
			values["released_at"] = now
		}
		row, err := tx.UpdateByID(ctx, versions, id, values)
		if err == nil {
			result = versionFromRow(row.Data)
		}
		return err
	})
	return result, err
}
