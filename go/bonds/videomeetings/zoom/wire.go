package zoom

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/videomeetings"
)

const dateMilliseconds = "2006-01-02T15:04:05.000Z"

type wireMeeting struct {
	ID       json.RawMessage `json:"id"`
	Topic    string          `json:"topic"`
	JoinURL  string          `json:"join_url"`
	StartURL string          `json:"start_url"`
	Start    string          `json:"start_time"`
	Duration *int            `json:"duration"`
	Type     int             `json:"type"`
	Agenda   *string         `json:"agenda"`
	Password *string         `json:"password"`
	Timezone *string         `json:"timezone"`
	Settings map[string]any  `json:"settings"`
}

func (w wireMeeting) meeting() (videomeetings.Meeting, error) {
	var id string
	if len(w.ID) != 0 && w.ID[0] == '"' {
		if err := json.Unmarshal(w.ID, &id); err != nil {
			return videomeetings.Meeting{}, errors.New("zoom: invalid meeting id in response")
		}
	} else {
		var number json.Number
		if json.Unmarshal(w.ID, &number) == nil {
			id = number.String()
		}
	}
	if id == "" {
		return videomeetings.Meeting{}, errors.New("zoom: missing meeting id in response")
	}
	meeting := videomeetings.Meeting{ID: id, MeetingCode: id, Topic: w.Topic, JoinURL: w.JoinURL, StartURL: w.StartURL,
		DurationMinutes: w.Duration, Password: w.Password, Agenda: w.Agenda, Timezone: w.Timezone, Settings: readSettings(w.Settings)}
	if w.Start != "" {
		value, err := time.Parse(time.RFC3339Nano, w.Start)
		if err != nil {
			return videomeetings.Meeting{}, errors.New("zoom: invalid start time in meeting response")
		}
		meeting.StartTime = &value
	}
	switch w.Type {
	case 1:
		meeting.Type = videomeetings.Instant
	case 2:
		meeting.Type = videomeetings.Scheduled
	case 3, 8:
		meeting.Type = videomeetings.Recurring
	}
	return meeting, nil
}

func meetingType(kind videomeetings.Type, hasStart bool) int {
	switch kind {
	case videomeetings.Instant:
		return 1
	case videomeetings.Scheduled:
		return 2
	case videomeetings.Recurring:
		return 8
	default:
		if hasStart {
			return 2
		}
		return 1
	}
}

func put[T any](object map[string]any, field string, value *T) {
	if value != nil {
		object[field] = *value
	}
}

func meetingBody(options videomeetings.UpdateOptions) map[string]any {
	body := make(map[string]any)
	put(body, "topic", options.Topic)
	put(body, "agenda", options.Agenda)
	put(body, "password", options.Password)
	put(body, "duration", options.DurationMinutes)
	put(body, "timezone", options.Timezone)
	if options.StartTime != nil {
		body["start_time"] = options.StartTime.UTC().Format(dateMilliseconds)
	}
	if options.Settings != nil {
		settings := make(map[string]any)
		put(settings, "host_video", options.Settings.HostVideo)
		put(settings, "participant_video", options.Settings.ParticipantVideo)
		put(settings, "join_before_host", options.Settings.JoinBeforeHost)
		put(settings, "mute_upon_entry", options.Settings.MuteUponEntry)
		put(settings, "waiting_room", options.Settings.WaitingRoom)
		if options.Settings.AutoRecording != "" {
			settings["auto_recording"] = options.Settings.AutoRecording
		}
		maps.Copy(settings, options.Settings.Extra)
		if len(settings) > 0 {
			body["settings"] = settings
		}
	}
	return body
}

func readSettings(raw map[string]any) *videomeetings.Settings {
	if len(raw) == 0 {
		return nil
	}
	boolean := func(name string) *bool {
		if value, ok := raw[name].(bool); ok {
			return &value
		}
		return nil
	}
	recording, _ := raw["auto_recording"].(string)
	settings := videomeetings.Settings{
		HostVideo: boolean("host_video"), ParticipantVideo: boolean("participant_video"), JoinBeforeHost: boolean("join_before_host"),
		MuteUponEntry: boolean("mute_upon_entry"), WaitingRoom: boolean("waiting_room"), AutoRecording: recording,
	}
	known := []string{"host_video", "participant_video", "join_before_host", "mute_upon_entry", "waiting_room", "auto_recording"}
	for field, value := range raw {
		if !slices.Contains(known, field) {
			if settings.Extra == nil {
				settings.Extra = make(map[string]any)
			}
			settings.Extra[field] = value
		}
	}
	return &settings
}
