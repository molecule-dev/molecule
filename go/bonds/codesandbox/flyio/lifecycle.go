package flyio

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

// CreateAttemptRecord tracks an in-flight Fly Machine creation so crashes leave no orphaned apps or routes.
type CreateAttemptRecord struct {
	AttemptID     string         `json:"attemptId"`
	ProjectID     string         `json:"projectId"`
	AppName       string         `json:"appName"`
	Network       string         `json:"network,omitempty"`
	MachineID     string         `json:"machineId,omitempty"`
	AppOwned      bool           `json:"appOwned,omitempty"`
	PrivateRoutes []PrivateRoute `json:"privateRoutes,omitempty"`
	StartedAt     time.Time      `json:"startedAt"`
}

// CreateAttemptJournal durably persists in-flight create attempts for crash reconciliation.
type CreateAttemptJournal interface {
	Record(ctx context.Context, attempt CreateAttemptRecord) error
	Update(ctx context.Context, attempt CreateAttemptRecord) error
	Clear(ctx context.Context, attemptID string) error
	List(ctx context.Context) ([]CreateAttemptRecord, error)
}

// DestroyApp deletes a namespace-owned Fly app, releasing all its machines and volumes.
func (p *Provider) DestroyApp(ctx context.Context, appName string) error {
	if !p.appInNamespace(appName) {
		return codesandbox.ErrInput
	}
	err := p.request(ctx, http.MethodDelete, "/apps/"+appName, url.Values{"force": {"true"}}, nil, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil
	}
	return err
}

// DestroyAttempt cleans up every Fly resource created during an aborted or timed-out create attempt.
func (p *Provider) DestroyAttempt(ctx context.Context, attempt CreateAttemptRecord) error {
	var firstErr error
	if attempt.MachineID != "" && attempt.AppName != "" && p.appInNamespace(attempt.AppName) && machineID.MatchString(attempt.MachineID) {
		if err := p.request(ctx, http.MethodDelete, machinePath(attempt.AppName, attempt.MachineID), url.Values{"force": {"true"}}, nil, nil); err != nil && !errors.Is(err, codesandbox.ErrNotFound) {
			firstErr = err
		}
	}
	if len(attempt.PrivateRoutes) > 0 {
		if err := p.releasePrivateRoutes(ctx, attempt.Network, attempt.PrivateRoutes); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if attempt.AppOwned && attempt.AppName != "" && p.appInNamespace(attempt.AppName) {
		if err := p.DestroyApp(ctx, attempt.AppName); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if firstErr == nil && p.config.CreateAttemptJournal != nil && attempt.AttemptID != "" {
		_ = p.config.CreateAttemptJournal.Clear(ctx, attempt.AttemptID)
	}
	return firstErr
}

// ReconcileCreateAttempts tears down stale recorded create attempts older than maxAge.
func (p *Provider) ReconcileCreateAttempts(ctx context.Context, maxAge time.Duration) (int, error) {
	if p.config.CreateAttemptJournal == nil {
		return 0, nil
	}
	attempts, err := p.config.CreateAttemptJournal.List(ctx)
	if err != nil {
		return 0, err
	}
	cutoff := time.Now().UTC().Add(-maxAge)
	cleaned := 0
	for _, attempt := range attempts {
		if maxAge > 0 && !attempt.StartedAt.IsZero() && attempt.StartedAt.After(cutoff) {
			continue
		}
		if err := p.DestroyAttempt(ctx, attempt); err != nil {
			return cleaned, err
		}
		cleaned++
	}
	return cleaned, nil
}
