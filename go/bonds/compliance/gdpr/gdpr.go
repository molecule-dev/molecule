// Package gdpr connects subject access and erasure requests to application data collectors.
package gdpr

import (
	"context"
	"crypto/rand"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/compliance"
)

var (
	ErrInput  = errors.New("gdpr: invalid subject, export format, or consent")
	ErrConfig = errors.New("gdpr: invalid categories, collectors, or retention configuration")
)

var allCategories = []compliance.DataCategory{
	compliance.Profile, compliance.Activity, compliance.Preferences, compliance.Communications,
	compliance.Billing, compliance.Analytics, compliance.Content, compliance.Authentication,
}

// DataCollector includes one source in export. Delete must erase only the
// specified subject and be safe to retry after a partial failure.
type DataCollector struct {
	Category compliance.DataCategory
	Collect  func(context.Context, string) (any, error)
	Delete   func(context.Context, string) error
}

type Config struct {
	Categories                []compliance.DataCategory
	LegalObligationCategories []compliance.DataCategory
	DefaultLegalBasis         compliance.LegalBasis
	DataCollectors            []DataCollector

	// RetentionDays is reserved for retention sweeps. This provider never sweeps records.
	RetentionDays int
	// AutoPurge must be false until the provider supports automatic erasure.
	AutoPurge bool
}

type Provider struct {
	categories []compliance.DataCategory
	retained   []compliance.DataCategory
	legalBasis compliance.LegalBasis
	collectors []DataCollector
	mu         sync.RWMutex
	consents   map[string][]compliance.ConsentEntry
	logs       map[string][]compliance.ProcessingLogEntry
}

var _ compliance.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Categories == nil {
		config.Categories = allCategories
	}
	if config.LegalObligationCategories == nil {
		config.LegalObligationCategories = []compliance.DataCategory{compliance.Billing}
	}
	if config.DefaultLegalBasis == "" {
		config.DefaultLegalBasis = compliance.Consent
	}
	if config.AutoPurge || config.RetentionDays < 0 || !validCategories(config.Categories, allCategories) ||
		!validCategories(config.LegalObligationCategories, allCategories) || !validBasis(config.DefaultLegalBasis) {
		return nil, ErrConfig
	}
	for _, collector := range config.DataCollectors {
		if collector.Collect == nil || !slices.Contains(config.Categories, collector.Category) {
			return nil, ErrConfig
		}
	}
	return &Provider{
		categories: slices.Clone(config.Categories), retained: slices.Clone(config.LegalObligationCategories),
		legalBasis: config.DefaultLegalBasis, collectors: slices.Clone(config.DataCollectors),
		consents: make(map[string][]compliance.ConsentEntry), logs: make(map[string][]compliance.ProcessingLogEntry),
	}, nil
}

func (*Provider) Name() string { return "gdpr" }

// CollectorError preserves the failed operation and category without exposing
// the source error text to callers that log the returned error.
type CollectorError struct {
	Operation string
	Category  compliance.DataCategory
	err       error
}

func (e *CollectorError) Error() string {
	return "gdpr: " + e.Operation + " collector failed for " + string(e.Category)
}
func (e *CollectorError) Unwrap() error { return e.err }

func (p *Provider) ExportUserData(ctx context.Context, userID string, format compliance.ExportFormat) (compliance.UserDataExport, error) {
	if err := validateSubject(ctx, userID); err != nil {
		return compliance.UserDataExport{}, err
	}
	if format == "" {
		format = compliance.JSON
	}
	if format != compliance.JSON && format != compliance.CSV {
		return compliance.UserDataExport{}, ErrInput
	}
	data := make(map[string]any, len(p.collectors)+1)
	for _, source := range p.collectors {
		if err := ctx.Err(); err != nil {
			return compliance.UserDataExport{}, err
		}
		value, err := source.Collect(ctx, userID)
		if err != nil {
			return compliance.UserDataExport{}, &CollectorError{"export", source.Category, err}
		}
		key := string(source.Category)
		data[key] = value
	}
	if err := ctx.Err(); err != nil {
		return compliance.UserDataExport{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if consents := p.consents[userID]; len(consents) > 0 {
		data["consents"] = slices.Clone(consents)
	}
	now := time.Now().UTC()
	p.record(userID, "data_export", compliance.Profile, now)
	return compliance.UserDataExport{UserID: userID, ExportedAt: now, Format: format, Data: data, Categories: slices.Clone(p.categories)}, nil
}

func (p *Provider) DeleteUserData(ctx context.Context, userID string, options compliance.DeletionOptions) (compliance.DeletionResult, error) {
	if err := validateSubject(ctx, userID); err != nil {
		return compliance.DeletionResult{}, err
	}
	requested := options.Categories
	if requested == nil {
		requested = p.categories
	}
	if !validCategories(requested, p.categories) {
		return compliance.DeletionResult{}, ErrInput
	}
	retain := options.RetainLegalObligations == nil || *options.RetainLegalObligations
	result := compliance.DeletionResult{UserID: userID, Status: compliance.Completed,
		DeletedCategories: []compliance.DataCategory{}, RetainedCategories: []compliance.DataCategory{}, RequestedAt: time.Now().UTC()}
	var eraseConsent bool
	skipped := 0
	for _, category := range requested {
		if retain && slices.Contains(p.retained, category) {
			result.RetainedCategories = append(result.RetainedCategories, category)
			continue
		}
		eraseConsent = eraseConsent || category == compliance.Profile || category == compliance.Preferences
		deleted, err := p.deleteCategory(ctx, userID, category)
		if err != nil {
			return compliance.DeletionResult{}, err
		}
		if deleted {
			result.DeletedCategories = append(result.DeletedCategories, category)
		} else {
			skipped++
		}
	}
	if err := ctx.Err(); err != nil {
		return compliance.DeletionResult{}, err
	}
	switch {
	case len(result.DeletedCategories) == 0 && skipped > 0:
		result.Status = compliance.Failed
	case skipped > 0 || len(result.DeletedCategories) == 0 && len(result.RetainedCategories) > 0:
		result.Status = compliance.Partial
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	completedAt := time.Now().UTC()
	if len(result.DeletedCategories) > 0 {
		p.record(userID, "data_deletion", result.DeletedCategories[0], completedAt)
	}
	if result.Status != compliance.Failed {
		result.CompletedAt = &completedAt
	}
	if eraseConsent {
		p.eraseConsent(userID, len(result.RetainedCategories) > 0)
	}
	return result, nil
}

func (p *Provider) deleteCategory(ctx context.Context, userID string, category compliance.DataCategory) (bool, error) {
	var hooks []func(context.Context, string) error
	for _, source := range p.collectors {
		if source.Category == category {
			if source.Delete == nil {
				return false, nil
			}
			hooks = append(hooks, source.Delete)
		}
	}
	for _, erase := range hooks {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if err := erase(ctx, userID); err != nil {
			return false, &CollectorError{"delete", category, err}
		}
	}
	return len(hooks) > 0, nil
}

func (p *Provider) eraseConsent(userID string, retainLegal bool) {
	if retainLegal {
		kept := slices.DeleteFunc(p.consents[userID], func(entry compliance.ConsentEntry) bool {
			return entry.LegalBasis != compliance.LegalObligation
		})
		if len(kept) > 0 {
			p.consents[userID] = kept
			return
		}
	}
	delete(p.consents, userID)
}

func (p *Provider) GetConsent(ctx context.Context, userID string) (compliance.ConsentRecord, error) {
	if err := validateSubject(ctx, userID); err != nil {
		return compliance.ConsentRecord{}, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	entries := append([]compliance.ConsentEntry{}, p.consents[userID]...)
	var updatedAt time.Time
	for _, entry := range entries {
		if entry.UpdatedAt.After(updatedAt) {
			updatedAt = entry.UpdatedAt
		}
	}
	if len(entries) == 0 {
		updatedAt = time.Now().UTC()
	}
	return compliance.ConsentRecord{UserID: userID, Consents: entries, UpdatedAt: updatedAt}, nil
}

func (p *Provider) SetConsent(ctx context.Context, userID string, update compliance.ConsentUpdate) error {
	if err := validateSubject(ctx, userID); err != nil {
		return err
	}
	if len(update.Purpose) > 1024 || strings.TrimSpace(update.Purpose) == "" || update.LegalBasis != "" && !validBasis(update.LegalBasis) {
		return ErrInput
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := compliance.ConsentEntry{Purpose: update.Purpose, Granted: update.Granted, UpdatedAt: time.Now().UTC(), LegalBasis: update.LegalBasis}
	entries := p.consents[userID]
	index := slices.IndexFunc(entries, func(existing compliance.ConsentEntry) bool { return existing.Purpose == update.Purpose })
	if index < 0 {
		p.consents[userID] = append(entries, entry)
	} else {
		entries[index] = entry
	}
	activity := "consent_revoked"
	if update.Granted {
		activity = "consent_granted"
	}
	p.record(userID, activity, compliance.Preferences, entry.UpdatedAt)
	return nil
}

func (p *Provider) GetDataProcessingLog(ctx context.Context, userID string) ([]compliance.ProcessingLogEntry, error) {
	if err := validateSubject(ctx, userID); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return append([]compliance.ProcessingLogEntry{}, p.logs[userID]...), nil
}

func (p *Provider) record(userID, activity string, category compliance.DataCategory, now time.Time) {
	p.logs[userID] = append(p.logs[userID], compliance.ProcessingLogEntry{ID: rand.Text(), UserID: userID,
		Activity: activity, Category: category, LegalBasis: p.legalBasis, Processor: "gdpr-compliance-provider", Timestamp: now})
}

func validateSubject(ctx context.Context, userID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(userID) > 1024 || strings.TrimSpace(userID) == "" {
		return ErrInput
	}
	return nil
}

func validCategories(input, allowed []compliance.DataCategory) bool {
	seen := make(map[compliance.DataCategory]bool, len(input))
	for _, category := range input {
		if seen[category] || !slices.Contains(allowed, category) {
			return false
		}
		seen[category] = true
	}
	return true
}

func validBasis(basis compliance.LegalBasis) bool {
	switch basis {
	case compliance.Consent, compliance.Contract, compliance.LegalObligation, compliance.VitalInterests, compliance.PublicTask, compliance.LegitimateInterests:
		return true
	}
	return false
}
