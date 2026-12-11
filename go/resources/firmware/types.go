// Package firmware manages owned releases, device updates and rollout status.
package firmware

import (
	"context"
	"errors"
	"math"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// IsUUID reports whether value is a syntactically valid canonical UUID.
func IsUUID(value string) bool { return uuid.Valid(value) }

var (
	ErrNotFound     = errors.New("firmware: version not found")
	ErrNotPublished = errors.New("firmware: version is not published")
	ErrTargets      = errors.New("firmware: no owned target devices")
	ErrTaskNotFound = errors.New("firmware: update task not found")
)

type FieldError struct{ Field string }

func (*FieldError) Error() string { return "firmware: invalid input" }

type VersionStatus string
type RolloutStatus string
type Strategy string
type TaskStatus string

const (
	Draft      VersionStatus = "draft"
	Published  VersionStatus = "published"
	Deprecated VersionStatus = "deprecated"

	RolloutPending   RolloutStatus = "pending"
	Active           RolloutStatus = "active"
	RolloutCompleted RolloutStatus = "completed"
	RolloutFailed    RolloutStatus = "failed"
	Canceled         RolloutStatus = "canceled"

	Immediate Strategy = "immediate"
	Canary    Strategy = "canary"
	Gradual   Strategy = "gradual"

	Pending    TaskStatus = "pending"
	InProgress TaskStatus = "in_progress"
	Completed  TaskStatus = "completed"
	Failed     TaskStatus = "failed"
)

type Version struct {
	ID           string        `json:"id"`
	OwnerID      string        `json:"owner_id"`
	Version      string        `json:"version"`
	DeviceType   string        `json:"device_type"`
	ReleaseNotes string        `json:"release_notes"`
	DownloadURL  *string       `json:"download_url"`
	Checksum     *string       `json:"checksum"`
	FileSize     int64         `json:"file_size"`
	Status       VersionStatus `json:"status"`
	ReleasedAt   *string       `json:"released_at"`
	CreatedAt    string        `json:"created_at"`
	UpdatedAt    string        `json:"updated_at"`
}

type Rollout struct {
	ID              string        `json:"id"`
	OwnerID         string        `json:"owner_id"`
	FirmwareID      string        `json:"firmware_id"`
	FleetID         *string       `json:"fleet_id"`
	DeviceIDs       []string      `json:"device_ids"`
	Strategy        Strategy      `json:"strategy"`
	Status          RolloutStatus `json:"status"`
	TargetCount     int64         `json:"target_count"`
	CompletedCount  int64         `json:"completed_count"`
	FailedCount     int64         `json:"failed_count"`
	ProgressPercent int64         `json:"progress_percent"`
	CreatedAt       string        `json:"created_at"`
	UpdatedAt       string        `json:"updated_at"`
}

type VersionInput struct {
	ReleaseNotes *string                        `json:"release_notes"`
	DownloadURL  resourcewire.Optional[*string] `json:"download_url"`
	Checksum     resourcewire.Optional[*string] `json:"checksum"`
	FileSize     *Size                          `json:"file_size"`
}

type Size int64

type CreateVersion struct {
	Version    string `json:"version"`
	DeviceType string `json:"device_type"`
	VersionInput
}

type UpdateVersion struct {
	Status *VersionStatus `json:"status"`
	VersionInput
}

type CreateRollout struct {
	FirmwareID string   `json:"firmware_id"`
	DeviceIDs  []string `json:"device_ids"`
	FleetID    *string  `json:"fleet_id"`
	Strategy   Strategy `json:"strategy"`
}

type StatusInput struct {
	Status       TaskStatus `json:"status"`
	ErrorMessage *string    `json:"error_message"`
}

type ListOptions struct {
	DeviceType, Status, FirmwareID string
	Page, Limit                    int64
}

type DeviceIdentity struct {
	OwnerID  string
	DeviceID string
}

type Command struct {
	FirmwareID  string  `json:"firmware_id"`
	Version     string  `json:"version"`
	DownloadURL *string `json:"download_url"`
	Checksum    *string `json:"checksum"`
	RolloutID   string  `json:"rollout_id"`
}

// Inventory integrates an application's device registry and command queue.
// Target lookup, queue insertion, and installed version changes share the caller's transaction.
type Inventory interface {
	Targets(ctx context.Context, tx database.DataStore, owner string, devices []string, fleet *string) ([]string, error)
	Enqueue(ctx context.Context, tx database.DataStore, device DeviceIdentity, command Command, now time.Time) (database.Record, error)
	SetFirmware(ctx context.Context, tx database.DataStore, device DeviceIdentity, version string, now time.Time) error
}

func text(value string) bool { return len(value) <= 1<<20 && !strings.ContainsRune(value, 0) }

func releaseName(value string) bool { return value != "" && len(value) <= 1024 && text(value) }

func validURL(value string) bool {
	parsed, err := url.Parse(value)
	return err == nil && len(value) <= 16384 && text(value) && parsed.Hostname() != "" && parsed.User == nil &&
		(parsed.Scheme == "http" || parsed.Scheme == "https")
}

func versionStatus(value VersionStatus) bool {
	return value == Draft || value == Published || value == Deprecated
}
func rolloutStatus(value RolloutStatus) bool {
	return value == RolloutPending || value == Active || value == RolloutCompleted || value == RolloutFailed || value == Canceled
}
func strategy(value Strategy) bool { return value == Immediate || value == Canary || value == Gradual }
func taskStatus(value TaskStatus) bool {
	return value == Pending || value == InProgress || value == Completed || value == Failed
}
func (value TaskStatus) terminal() bool { return value == Completed || value == Failed }

func pagination(input ListOptions) (int, int, error) {
	limit, page := input.Limit, input.Page
	if limit == 0 {
		limit = 50
	}
	if page == 0 {
		page = 1
	}
	if limit < 1 || limit > 500 {
		return 0, 0, &FieldError{Field: "limit"}
	}
	if page < 1 || page-1 > math.MaxInt/limit {
		return 0, 0, &FieldError{Field: "page"}
	}
	return int(limit), int((page - 1) * limit), nil
}
