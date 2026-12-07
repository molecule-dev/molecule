package app

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

const notificationCursorTable = "payment_notification_cursors"

func (h handlers) userPaymentNotification(w http.ResponseWriter, r *http.Request) {
	platform := chi.URLParam(r, "provider")
	provider, ok := bond.GetNamed[payments.NotificationVerifier](h.billing.registry, payments.Category, platform)
	if !ok {
		httpmiddleware.WriteError(w, 401, "user.payment.verificationNotConfigured", "Payment notification authentication is unavailable.")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	payload, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2<<20))
	if err != nil {
		httpmiddleware.WriteJSON(w, 400, object{"error": "Invalid webhook event"})
		return
	}
	now, ctx := h.clock(), r.Context()
	notice, err := provider.VerifyNotification(ctx, r.Header, payload, now)
	if errors.Is(err, payments.ErrProviderConfig) {
		httpmiddleware.WriteError(w, 503, billingConfigKey, "Payment provider is not configured.")
		return
	}
	if err != nil || notice.ID != "" && (!resourcewire.ReferenceSegment(notice.ID) ||
		!resourcewire.ReferenceSegment(notice.TransactionID) || notice.OccurredAt.IsZero() || notice.OccurredAt.After(now.Add(5*time.Minute))) {
		httpmiddleware.WriteJSON(w, 400, object{"error": "Invalid webhook event"})
		return
	}
	if notice.ID != "" {
		if err := h.applyPaymentNotification(ctx, platform, notice, now); err != nil {
			httpmiddleware.WriteError(w, 503, "user.payment.notificationFailed", "Could not apply the payment notification.")
			return
		}
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "OK")
}

func (h handlers) applyPaymentNotification(ctx context.Context, platform string, notice payments.Notification, now time.Time) error {
	verified, err := h.billing.ledger.FindByTransaction(ctx, platform, notice.TransactionID)
	if err != nil || verified == nil || notice.CustomerID != "" && notice.CustomerID != savedCustomer(verified) {
		return err
	}
	plan, found := h.billing.catalog.FindByIdentifier(platform, notice.ProductID)
	if !found {
		plan, found = h.billing.catalog.FindByIdentifier(platform, notice.PriceID)
	}
	changed := false
	err = h.billing.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		user := verified.UserID
		locked, err := resourcewire.LockOwner(ctx, tx, user)
		if err != nil || !locked {
			return err
		}
		latest, err := h.billing.ledger.FindByUserIn(ctx, tx, user, platform)
		if err != nil || latest == nil || latest.TransactionID != notice.TransactionID {
			return err
		}
		newer, err := advancePaymentCursor(ctx, tx, platform, notice)
		if err != nil || !newer {
			return err
		}
		row, err := tx.FindByID(ctx, "users", user)
		if err != nil || row == nil {
			return err
		}
		current, _ := row["planKey"].(string)
		if current != "" {
			currentPlan, known := h.billing.catalog.FindByKey(current)
			if !known || currentPlan.Platform != platform {
				return nil
			}
		}
		fields := database.Record{"updatedAt": now.UTC()}
		if notice.Revoked {
			fields["planKey"], fields["planAutoRenews"], fields["planExpiresAt"] = "", false, nil
		} else if found && payments.IsActiveStatus(notice.Status) && notice.ExpiresAt != nil && notice.ExpiresAt.After(now) {
			fields["planKey"], fields["planAutoRenews"], fields["planExpiresAt"] = plan.Key, notice.AutoRenews, notice.ExpiresAt
		} else {
			return nil
		}
		_, err = tx.UpdateByID(ctx, "users", user, fields)
		changed = err == nil
		return err
	})
	if changed && err == nil {
		h.invalidatePlan(verified.UserID)
	}
	return err
}

func advancePaymentCursor(ctx context.Context, tx database.DataStore, platform string, notice payments.Notification) (bool, error) {
	where := []database.Condition{{Field: "platformKey", Operator: database.Equal, Value: platform},
		{Field: "transactionId", Operator: database.Equal, Value: notice.TransactionID}}
	row, err := tx.FindOne(ctx, notificationCursorTable, where)
	if err != nil {
		return false, err
	}
	when := notice.OccurredAt.UnixMilli()
	values := database.Record{"eventId": notice.ID, "occurredAt": when, "revoked": notice.Revoked}
	if row == nil {
		values["id"], values["platformKey"], values["transactionId"] = uuid.New(), platform, notice.TransactionID
		_, err = tx.Create(ctx, notificationCursorTable, values)
		return err == nil, err
	}
	previous, _ := row["occurredAt"].(int64)
	if row["eventId"] == notice.ID || previous > when || previous == when && (!notice.Revoked || resourcewire.Bool(row["revoked"])) {
		return false, nil
	}
	_, err = tx.UpdateByID(ctx, notificationCursorTable, resourcewire.ID(row["id"]), values)
	return err == nil, err
}
