package livekit

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/videorooms"
)

type recordingFile struct {
	Location string          `json:"location"`
	Duration json.RawMessage `json:"duration"`
}

type egressData struct {
	ID         string          `json:"egressId"`
	IDSnake    string          `json:"egress_id"`
	Room       string          `json:"roomName"`
	RoomSnake  string          `json:"room_name"`
	Started    json.RawMessage `json:"startedAt"`
	StartSnake json.RawMessage `json:"started_at"`
	Status     json.RawMessage `json:"status"`
	Files      []recordingFile `json:"fileResults"`
	FilesSnake []recordingFile `json:"file_results"`
}

func (p *Provider) ListRecordings(ctx context.Context, room string) ([]videorooms.Recording, error) {
	if !isRoom(room) {
		return nil, ErrInput
	}
	var response struct{ Items []egressData }
	if err := p.call(ctx, "Egress/ListEgress", grant{RoomRecord: true}, map[string]string{"room_name": room}, &response); err != nil {
		return nil, err
	}
	result := make([]videorooms.Recording, 0, len(response.Items))
	for _, row := range response.Items {
		if row.Room == "" {
			row.Room = row.RoomSnake
		}
		if row.ID == "" {
			row.ID = row.IDSnake
		}
		if row.Room == room && row.ID != "" {
			result = append(result, row.recording())
		}
	}
	return result, nil
}

func (row egressData) recording() videorooms.Recording {
	value := videorooms.Recording{ID: row.ID, RoomName: row.Room, Status: egressStatus(row.Status)}
	start := nano(row.Started)
	if start == 0 {
		start = nano(row.StartSnake)
	}
	if start != 0 {
		stamp := time.Unix(0, start).UTC()
		value.StartedAt = &stamp
	}
	files := row.Files
	if len(files) == 0 {
		files = row.FilesSnake
	}
	if len(files) != 0 {
		value.DownloadURL = files[0].Location
		if ns := nano(files[0].Duration); ns > 0 {
			seconds := time.Duration(ns).Seconds()
			value.Duration = &seconds
		}
	}
	return value
}

func nano(raw json.RawMessage) int64 {
	value, _ := strconv.ParseInt(strings.Trim(string(raw), `"`), 10, 64)
	return value
}

func egressStatus(raw json.RawMessage) videorooms.RecordingStatus {
	switch strings.Trim(string(raw), `"`) {
	case "EGRESS_COMPLETE", "3":
		return videorooms.Ready
	case "EGRESS_FAILED", "EGRESS_ABORTED", "EGRESS_LIMIT_REACHED", "4", "5", "6":
		return videorooms.Failed
	default:
		return videorooms.Processing
	}
}
