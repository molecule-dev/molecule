package invoice

import (
	"context"
	"encoding/json"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func (s *Service) edit(ctx context.Context, userID, id string, fn func(context.Context, database.DataStore, Invoice) error) error {
	if !uuid.Valid(userID) || !uuid.Valid(id) {
		return ErrNotFound
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, tx, userID)
		if err != nil {
			return err
		}
		if !locked {
			return ErrNotFound
		}
		row, err := tx.UpdateMany(ctx, table, []database.Condition{eq("id", id), eq("user_id", userID)}, database.Record{"id": id})
		if err != nil {
			return err
		}
		if row.Affected != 1 {
			return ErrNotFound
		}
		invoice, err := get(ctx, tx, userID, id)
		if err != nil {
			return err
		}
		return fn(ctx, tx, invoice)
	})
}

func (s *Service) Update(ctx context.Context, userID, id string, patch UpdateInput) (Invoice, error) {
	if err := validateOptions(patch.Notes, patch.Currency); err != nil {
		return Invoice{}, err
	}
	if patch.Status != nil && !patch.Status.valid() {
		return Invoice{}, &InvalidInput{"status", "invalid_value", "Invalid invoice status"}
	}
	var result Invoice
	err := s.edit(ctx, userID, id, func(ctx context.Context, tx database.DataStore, existing Invoice) error {
		values, err := patchValues(existing, patch)
		if err != nil {
			return err
		}
		if len(values) == 0 {
			result = existing
			return nil
		}
		now := s.clock().UTC()
		values["updated_at"] = now
		if patch.Status != nil && *patch.Status == Paid && existing.Status != Paid {
			values["paid_at"] = now
			paid := existing.Total
			if total, ok := values["total"].(float64); ok {
				paid = total
			}
			values["amount_paid"] = paid
		}
		if _, err = tx.UpdateByID(ctx, table, id, values); err != nil {
			return err
		}
		result, err = get(ctx, tx, userID, id)
		return err
	})
	return result, err
}

func patchValues(existing Invoice, patch UpdateInput) (database.Record, error) {
	values := make(database.Record)
	items, tax := existing.Items, existing.TaxRate
	if patch.Items != nil {
		items = *patch.Items
		if items == nil {
			items = []LineItem{}
		}
		data, err := json.Marshal(items)
		if err != nil {
			return nil, &InvalidInput{"items", "invalid_type", "Invalid line-item values"}
		}
		values["items"] = string(data)
	}
	if patch.TaxRate != nil {
		tax = *patch.TaxRate
	}
	if patch.Items != nil || patch.TaxRate != nil {
		totals, err := ComputeTotals(items, tax)
		if err != nil {
			return nil, err
		}
		values["subtotal"], values["tax_amount"], values["total"] = totals.Subtotal, totals.TaxAmount, totals.Total
	}
	if patch.TaxRate != nil {
		values["tax_rate"] = round(tax)
	}
	if patch.DueDate != nil {
		due, err := dueDate(patch.DueDate)
		if err != nil {
			return nil, err
		}
		values["due_date"] = *due
	}
	if patch.Notes != nil {
		values["notes"] = *patch.Notes
	}
	if patch.Currency != nil {
		values["currency"] = *patch.Currency
	}
	if patch.Status != nil {
		values["status"] = *patch.Status
	}
	return values, nil
}

func (s *Service) RecordPayment(ctx context.Context, userID, id string, amount float64) (Invoice, error) {
	if !nonnegative(amount) || amount == 0 || amount > maxAmount {
		return Invoice{}, &InvalidInput{"amount", "too_small", "Expected a positive payment amount"}
	}
	var result Invoice
	err := s.edit(ctx, userID, id, func(ctx context.Context, tx database.DataStore, current Invoice) error {
		payment := decimalAmount(current.AmountPaid)
		payment.Add(payment, decimalAmount(amount))
		cents, valid := roundedCents(payment)
		if !valid {
			return amountOverflow("amount")
		}
		paid := float64(cents) / 100
		now := s.clock().UTC()
		values := database.Record{"amount_paid": paid, "status": Partial, "updated_at": now}
		if paid >= current.Total {
			values["status"], values["paid_at"] = Paid, now
		}
		if _, err := tx.UpdateByID(ctx, table, id, values); err != nil {
			return err
		}
		var err error
		result, err = get(ctx, tx, userID, id)
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, userID, id string) error {
	return s.edit(ctx, userID, id, func(ctx context.Context, tx database.DataStore, _ Invoice) error {
		_, err := tx.DeleteMany(ctx, table, []database.Condition{eq("id", id), eq("user_id", userID)})
		return err
	})
}
