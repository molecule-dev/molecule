// Package invoice implements owner-scoped invoices and payment accounting.
package invoice

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
	"unicode/utf16"
)

const Category = "resource.invoice"
const maxAmount = 9_999_999_999.99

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

func round(n float64) float64 { return math.Floor(n*100+0.5) / 100 }

func nonnegative(value float64) bool { return value >= 0 && !math.IsInf(value, 0) }

// ComputeTotals rounds at the same subtotal and tax boundaries as the wire contract.
func ComputeTotals(items []LineItem, taxRate float64) (Totals, error) {
	if !nonnegative(taxRate) || taxRate > 100 {
		return Totals{}, &InvalidInput{"tax_rate", "invalid_type", "Expected a tax rate from 0 to 100"}
	}
	var subtotal float64
	for i, item := range items {
		field := fmt.Sprintf("items.%d.", i)
		if item.Description == "" || strings.ContainsRune(item.Description, 0) {
			return Totals{}, &InvalidInput{field + "description", "too_small", "Expected a nonempty description"}
		}
		if !nonnegative(item.Quantity) || item.Quantity == 0 {
			return Totals{}, &InvalidInput{field + "quantity", "too_small", "Expected a positive quantity"}
		}
		if !nonnegative(item.UnitPrice) {
			return Totals{}, &InvalidInput{field + "unit_price", "too_small", "Expected a nonnegative unit price"}
		}
		subtotal += item.Quantity * item.UnitPrice
	}
	subtotal = round(subtotal)
	tax := round(subtotal * (taxRate / 100))
	total := round(subtotal + tax)
	if !nonnegative(total) || total > maxAmount {
		return Totals{}, &InvalidInput{"items", "too_big", "Invoice total exceeds the supported precision"}
	}
	return Totals{Subtotal: subtotal, TaxAmount: tax, Total: total}, nil
}

func validateOptions(due, notes, currency *string) error {
	if due != nil {
		parsed, err := time.Parse(time.DateOnly, *due)
		if err != nil || parsed.Year() == 0 {
			return &InvalidInput{"due_date", "invalid_format", "Expected a date in YYYY-MM-DD format"}
		}
	}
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
