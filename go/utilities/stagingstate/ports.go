package stagingstate

import (
	"context"
	"fmt"

	"github.com/molecule-dev/molecule/go/core/staging"
)

func allocate(state State, limits staging.PortRange) (Ports, error) {
	if limits.Start < 1 || limits.End > 65535 || limits.End < limits.Start {
		return Ports{}, fmt.Errorf("staging state: invalid port range %d–%d", limits.Start, limits.End)
	}
	occupied := make(map[int]bool)
	for _, record := range state.Environments {
		occupied[record.Ports.API], occupied[record.Ports.App], occupied[record.Ports.DB] = true, true, true
	}
	var available []int
	for port := limits.Start; port <= limits.End && len(available) < 3; port++ {
		if !occupied[port] {
			available = append(available, port)
		}
	}
	if len(available) < 3 {
		return Ports{}, fmt.Errorf("staging state: no free ports in range %d–%d", limits.Start, limits.End)
	}
	return Ports{API: available[0], App: available[1], DB: available[2]}, nil
}

// Allocate returns the first available ports in the project state.
func (s *Store) Allocate(ctx context.Context, limits staging.PortRange) (Ports, error) {
	state, err := s.Load(ctx)
	if err != nil {
		return Ports{}, err
	}
	return allocate(state, limits)
}

// Reserve allocates and persists ports while holding the same project lock.
// Redeploying an existing branch keeps its reserved ports.
func (s *Store) Reserve(ctx context.Context, record Record, limits staging.PortRange) (Record, error) {
	var result Record
	err := s.modify(ctx, func(state State) error {
		found, exists := state.Environments[record.Slug]
		if exists && (found.Branch != record.Branch || found.Driver != record.Driver) {
			return ErrEnvironmentConflict
		}
		if exists && found.Ports.API != 0 && found.Ports.App != 0 && found.Ports.DB != 0 {
			record.Ports = found.Ports
			if record.CreatedAt == "" {
				record.CreatedAt = found.CreatedAt
			}
		} else {
			ports, err := allocate(state, limits)
			if err != nil {
				return err
			}
			record.Ports = ports
		}
		state.Environments[record.Slug] = record
		result = record
		return nil
	})
	if err != nil {
		return Record{}, err
	}
	return result, nil
}
