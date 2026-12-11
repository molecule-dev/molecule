// Package compliance provides a registry contract for user data and consent.
package compliance

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "compliance"

var ErrUnbonded = errors.New("compliance provider is not configured")

type ExportFormat string

const (
	JSON ExportFormat = "json"
	CSV  ExportFormat = "csv"
)

type DataCategory string

const (
	Profile        DataCategory = "profile"
	Activity       DataCategory = "activity"
	Preferences    DataCategory = "preferences"
	Communications DataCategory = "communications"
	Billing        DataCategory = "billing"
	Analytics      DataCategory = "analytics"
	Content        DataCategory = "content"
	Authentication DataCategory = "authentication"
)

type LegalBasis string

const (
	Consent             LegalBasis = "consent"
	Contract            LegalBasis = "contract"
	LegalObligation     LegalBasis = "legal_obligation"
	VitalInterests      LegalBasis = "vital_interests"
	PublicTask          LegalBasis = "public_task"
	LegitimateInterests LegalBasis = "legitimate_interests"
)

type DeletionStatus string

const (
	Pending    DeletionStatus = "pending"
	InProgress DeletionStatus = "in_progress"
	Completed  DeletionStatus = "completed"
	Failed     DeletionStatus = "failed"
	Partial    DeletionStatus = "partial"
)

type Config struct {
	RetentionDays int            `json:"retentionDays,omitempty"`
	AutoPurge     bool           `json:"autoPurge,omitempty"`
	Categories    []DataCategory `json:"categories,omitempty"`
}

type UserDataExport struct {
	UserID     string         `json:"userId"`
	ExportedAt time.Time      `json:"exportedAt"`
	Format     ExportFormat   `json:"format"`
	Data       map[string]any `json:"data"`
	Categories []DataCategory `json:"categories"`
}

type DeletionOptions struct {
	Categories             []DataCategory `json:"categories,omitempty"`
	RetainLegalObligations *bool          `json:"retainLegalObligations,omitempty"`
	Reason                 string         `json:"reason,omitempty"`
}

type DeletionResult struct {
	UserID             string         `json:"userId"`
	Status             DeletionStatus `json:"status"`
	DeletedCategories  []DataCategory `json:"deletedCategories"`
	RetainedCategories []DataCategory `json:"retainedCategories"`
	RequestedAt        time.Time      `json:"requestedAt"`
	CompletedAt        *time.Time     `json:"completedAt,omitempty"`
}

type ConsentEntry struct {
	Purpose    string     `json:"purpose"`
	Granted    bool       `json:"granted"`
	UpdatedAt  time.Time  `json:"updatedAt"`
	LegalBasis LegalBasis `json:"legalBasis,omitempty"`
}

type ConsentRecord struct {
	UserID    string         `json:"userId"`
	Consents  []ConsentEntry `json:"consents"`
	UpdatedAt time.Time      `json:"updatedAt"`
}

type ConsentUpdate struct {
	Purpose    string     `json:"purpose"`
	Granted    bool       `json:"granted"`
	LegalBasis LegalBasis `json:"legalBasis,omitempty"`
}

type ProcessingLogEntry struct {
	ID         string         `json:"id"`
	UserID     string         `json:"userId"`
	Activity   string         `json:"activity"`
	Category   DataCategory   `json:"category"`
	LegalBasis LegalBasis     `json:"legalBasis"`
	Processor  string         `json:"processor"`
	Timestamp  time.Time      `json:"timestamp"`
	Details    map[string]any `json:"details,omitempty"`
}

type Provider interface {
	ExportUserData(context.Context, string, ExportFormat) (UserDataExport, error)
	DeleteUserData(context.Context, string, DeletionOptions) (DeletionResult, error)
	GetConsent(context.Context, string) (ConsentRecord, error)
	SetConsent(context.Context, string, ConsentUpdate) error
	GetDataProcessingLog(context.Context, string) ([]ProcessingLogEntry, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func ExportUserData(ctx context.Context, registry *bond.Registry, userID string, format ExportFormat) (UserDataExport, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return UserDataExport{}, err
	}
	return provider.ExportUserData(ctx, userID, format)
}

func DeleteUserData(ctx context.Context, registry *bond.Registry, userID string, options DeletionOptions) (DeletionResult, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return DeletionResult{}, err
	}
	return provider.DeleteUserData(ctx, userID, options)
}

func GetConsent(ctx context.Context, registry *bond.Registry, userID string) (ConsentRecord, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return ConsentRecord{}, err
	}
	return provider.GetConsent(ctx, userID)
}

func SetConsent(ctx context.Context, registry *bond.Registry, userID string, consent ConsentUpdate) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.SetConsent(ctx, userID, consent)
}

func GetDataProcessingLog(ctx context.Context, registry *bond.Registry, userID string) ([]ProcessingLogEntry, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetDataProcessingLog(ctx, userID)
}
