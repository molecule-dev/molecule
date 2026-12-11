package booking

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

var ErrDateRequired = errors.New("booking: date is required")

// CanTransition reports the allowed lifecycle changes for a booking.
func (s Status) CanTransition(next Status) bool {
	switch s {
	case Pending:
		return next == Confirmed || next == Cancelled
	case Confirmed:
		return next == Cancelled || next == Completed || next == NoShow
	default:
		return false
	}
}

func (s *Service) update(ctx context.Context, user, id string, changes func(context.Context, database.DataStore, Booking) (database.Record, error)) (Booking, error) {
	var result Booking
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		current, err := lookup(ctx, tx, user, id)
		if err != nil {
			return err
		}
		if err := mutex(ctx, tx, current.ResourceType, current.ResourceID); err != nil {
			return err
		}
		current, err = lookup(ctx, tx, user, id)
		if err != nil {
			return err
		}
		values, err := changes(ctx, tx, current)
		if err != nil {
			return err
		}
		values["updatedAt"] = s.clock().UTC()
		row, err := tx.UpdateByID(ctx, table, id, values)
		if err == nil {
			result = fromRow(row.Data)
		}
		return err
	})
	return result, err
}

// Reschedule moves a pending or confirmed booking if the resource is free.
func (s *Service) Reschedule(ctx context.Context, user, id string, input Reschedule) (Booking, error) {
	if input.StartTime == "" {
		return Booking{}, ErrStartTime
	}
	start, err := dates(input.StartTime)
	if err != nil {
		return Booking{}, err
	}
	return s.update(ctx, user, id, func(ctx context.Context, tx database.DataStore, current Booking) (database.Record, error) {
		if current.Status != Pending && current.Status != Confirmed {
			return nil, &TransitionError{Status: current.Status}
		}
		duration := current.Duration
		if input.Duration != nil {
			duration = *input.Duration
		}
		end, err := endTime(start, duration)
		if err != nil {
			return nil, err
		}
		conflict, err := overlaps(ctx, tx, current.ResourceType, current.ResourceID, id, start, end)
		if err != nil {
			return nil, err
		}
		if conflict {
			return nil, ErrConflict
		}
		return database.Record{"startTime": start, "endTime": end, "duration": duration}, nil
	})
}

// Transition sets the booking status and records an optional cancellation reason.
func (s *Service) Transition(ctx context.Context, user, id string, next Status, reason string) (Booking, error) {
	return s.update(ctx, user, id, func(_ context.Context, _ database.DataStore, current Booking) (database.Record, error) {
		if !current.Status.CanTransition(next) {
			return nil, &TransitionError{Status: current.Status}
		}
		values := database.Record{"status": next}
		if next == Cancelled {
			metadata := make(map[string]any)
			if current.Metadata != nil {
				metadata = *current.Metadata
			}
			if reason != "" {
				metadata["cancellationReason"] = reason
			}
			value, err := resourcewire.JSONText(metadata, len(metadata) == 0)
			if err != nil {
				return nil, err
			}
			values["metadata"] = value
		}
		return values, nil
	})
}

// Availability generates twelve hourly UTC slots starting at 08:00.
func (s *Service) Availability(ctx context.Context, kind, id, date string, duration int) ([]Slot, error) {
	if date == "" {
		return nil, ErrDateRequired
	}
	if !reference(kind) || !reference(id) {
		return nil, ErrRequired
	}
	day, err := dates(date)
	if err != nil {
		return nil, err
	}
	first, span, err := slotSchedule(day, duration)
	if err != nil {
		return nil, err
	}
	var slots []Slot
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		// Read one consistent view without loading every reservation in the range.
		if err := mutex(ctx, tx, kind, id); err != nil {
			return err
		}
		var err error
		slots, err = generateTimeSlots(first, span, func(start, end time.Time) (bool, error) {
			return overlaps(ctx, tx, kind, id, "", start, end)
		})
		return err
	})
	return slots, err
}

// GenerateTimeSlots returns UTC business-hour slots and applies half-open overlap rules.
func GenerateTimeSlots(date string, durationMinutes int, existing []Booking) ([]Slot, error) {
	day, err := dates(date)
	if err != nil {
		return nil, err
	}
	first, span, err := slotSchedule(day, durationMinutes)
	if err != nil {
		return nil, err
	}
	type interval struct{ start, end time.Time }
	intervals := make([]interval, 0, len(existing))
	for _, booking := range existing {
		if booking.Status == Cancelled {
			continue
		}
		start, startErr := dates(booking.StartTime)
		end, endErr := dates(booking.EndTime)
		if startErr == nil && endErr == nil {
			intervals = append(intervals, interval{start: start, end: end})
		}
	}
	return generateTimeSlots(first, span, func(start, end time.Time) (bool, error) {
		for _, booked := range intervals {
			if start.Before(booked.end) && end.After(booked.start) {
				return true, nil
			}
		}
		return false, nil
	})
}

func slotSchedule(day time.Time, duration int) (time.Time, time.Duration, error) {
	if duration <= 0 {
		duration = 60
	}
	first := time.Date(day.Year(), day.Month(), day.Day(), 8, 0, 0, 0, time.UTC)
	if _, err := endTime(first.Add(11*time.Hour), duration); err != nil {
		return time.Time{}, 0, err
	}
	return first, time.Duration(duration) * time.Minute, nil
}

func generateTimeSlots(first time.Time, span time.Duration, conflicts func(start, end time.Time) (bool, error)) ([]Slot, error) {
	slots := make([]Slot, 0, 12)
	for hour := range 12 {
		start := first.Add(time.Duration(hour) * time.Hour)
		end := start.Add(span)
		conflict, err := conflicts(start, end)
		if err != nil {
			return nil, err
		}
		slots = append(slots, Slot{StartTime: resourcewire.Time(start), EndTime: resourcewire.Time(end), Available: !conflict})
	}
	return slots, nil
}
