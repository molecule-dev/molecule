package payments

import (
	"context"
	"errors"
)

const PlanCategory = "plans"
const RecordCategory = "paymentRecords"

// ErrRecordConflict reports a transaction already claimed by an account.
var ErrRecordConflict = errors.New("payments: transaction already claimed")

type Plan struct {
	Key                 string          `json:"planKey"`
	Platform            string          `json:"platformKey"`
	ProductID           string          `json:"platformProductId"`
	PriceIDs            []string        `json:"platformPriceIds,omitempty"`
	Alias               string          `json:"alias"`
	Period              string          `json:"period"`
	Price               string          `json:"price"`
	AutoRenews          *bool           `json:"autoRenews,omitempty"`
	Title               string          `json:"title"`
	TitleKey            string          `json:"titleKey,omitempty"`
	Description         string          `json:"description"`
	DescriptionKey      string          `json:"descriptionKey,omitempty"`
	ShortDescription    string          `json:"shortDescription,omitempty"`
	ShortDescriptionKey string          `json:"shortDescriptionKey,omitempty"`
	Highlight           string          `json:"highlightedDescription,omitempty"`
	HighlightKey        string          `json:"highlightedDescriptionKey,omitempty"`
	Capabilities        map[string]bool `json:"capabilities"`
}

// PlanService matches billing identifiers in the rail that supplied them.
type PlanService interface {
	FindByKey(string) (Plan, bool)
	FindByIdentifier(platform, identifier string) (Plan, bool)
	Default() Plan
	All() []Plan
}

// Record is a verified payment observation. Receipt is only for server-side use.
type Record struct {
	ID                                         string `json:"id,omitempty"`
	UserID, Platform, TransactionID, ProductID string
	Data                                       map[string]any
	Receipt                                    *string `json:"-"`
	CreatedAt, UpdatedAt                       string
}

// RecordService stores the first-claim-wins link used by subscription verification.
// A nil pointer is a missing record. Storage errors are returned to the caller.
type RecordService interface {
	Store(context.Context, Record) error
	FindByTransaction(ctx context.Context, platform, transaction string) (*Record, error)
	FindByCustomerData(ctx context.Context, platform, key, value string) (string, error)
	FindByUser(ctx context.Context, userID, platform string) (*Record, error)
	DeleteByUser(context.Context, string) error
}
