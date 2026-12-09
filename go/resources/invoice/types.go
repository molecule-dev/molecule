// Package invoice implements owner-scoped invoices and payment accounting.
package invoice

import (
	"errors"
	"strings"
	"time"
	"unicode/utf16"
)

const Category = "resource.invoice"

var ErrNotFound = errors.New("invoice: not found")

type Status string

const (
	Draft   Status = "draft"
	Sent    Status = "sent"
	Partial Status = "partial"
	Paid    Status = "paid"
	Overdue Status = "overdue"
	Void    Status = "void"
)

func (s Status) valid() bool {
	switch s {
	case Draft, Sent, Partial, Paid, Overdue, Void:
		return true
	default:
		return false
	}
}

type LineItem struct {
	Description string  `json:"description"`
	Quantity    float64 `json:"quantity"`
	UnitPrice   float64 `json:"unit_price"`
}

type Totals struct {
	Subtotal  float64 `json:"subtotal"`
	TaxAmount float64 `json:"tax_amount"`
	Total     float64 `json:"total"`
}

type Invoice struct {
	ID       string     `json:"id"`
	UserID   string     `json:"user_id"`
	ClientID string     `json:"client_id"`
	Number   string     `json:"number"`
	Status   Status     `json:"status"`
	Items    []LineItem `json:"items"`
	Totals
	TaxRate    float64 `json:"tax_rate"`
	AmountPaid float64 `json:"amount_paid"`
	Currency   string  `json:"currency"`
	IssueDate  string  `json:"issue_date"`
	DueDate    *string `json:"due_date"`
	PaidAt     *string `json:"paid_at"`
	Notes      *string `json:"notes"`
	CreatedAt  string  `json:"created_at"`
	UpdatedAt  string  `json:"updated_at"`
}

type CreateInput struct {
	ClientID string     `json:"client_id"`
	Items    []LineItem `json:"items"`
	DueDate  *string    `json:"due_date"`
	Notes    *string    `json:"notes"`
	TaxRate  *float64   `json:"tax_rate"`
	Currency *string    `json:"currency"`
}

type UpdateInput struct {
	Items    *[]LineItem `json:"items"`
	DueDate  *string     `json:"due_date"`
	Notes    *string     `json:"notes"`
	TaxRate  *float64    `json:"tax_rate"`
	Currency *string     `json:"currency"`
	Status   *Status     `json:"status"`
}

type Query struct {
	ClientID    string
	Status      Status
	Page, Limit int64
}

type Page struct {
	Data  []Invoice `json:"data"`
	Total int64     `json:"total"`
	Page  int64     `json:"page"`
	Limit int64     `json:"limit"`
}

type InvalidInput struct{ Field, Code, Message string }

func (e *InvalidInput) Error() string { return e.Field + ": " + e.Message }

type rejectedInput struct {
	key, message string
	cause        *InvalidInput
}

func (e *rejectedInput) Error() string    { return e.message }
func (e *rejectedInput) StatusCode() int  { return 400 }
func (e *rejectedInput) ErrorKey() string { return e.key }
func (e *rejectedInput) Unwrap() error    { return e.cause }

func dueDate(value *string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	day := (*value)[:min(10, len(*value))]
	if parsed, err := time.Parse(time.DateOnly, day); err != nil || parsed.Year() == 0 || parsed.Format(time.DateOnly) != day {
		return nil, &rejectedInput{"invoice.invalidDueDate", "Invoice due date is invalid",
			&InvalidInput{"due_date", "invalid_format", "Expected a valid calendar date"}}
	}
	return &day, nil
}

func validateOptions(notes, currency *string) error {
	if notes != nil && strings.ContainsRune(*notes, 0) {
		return &InvalidInput{"notes", "invalid_format", "Notes include an invalid character"}
	}
	if currency != nil {
		length := len(utf16.Encode([]rune(*currency)))
		if length < 3 || length > 8 || strings.ContainsRune(*currency, 0) {
			return &InvalidInput{"currency", "invalid_format", "Expected a currency from 3 to 8 characters"}
		}
	}
	return nil
}
