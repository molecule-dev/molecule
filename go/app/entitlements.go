package app

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/entitlements"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

func loadEntitlementPlan(store database.DataStore) entitlements.PlanLoader {
	return func(ctx context.Context, user string) (entitlements.StoredPlan, bool, error) {
		if !isID(user) {
			return entitlements.StoredPlan{}, false, nil
		}
		row, err := store.FindByID(ctx, "users", user)
		if err != nil || row == nil {
			return entitlements.StoredPlan{}, false, err
		}
		key, _ := row["planKey"].(string)
		plan := entitlements.StoredPlan{PlanKey: key, Anonymous: resourcewire.Bool(row["isAnonymous"])}
		if row["planExpiresAt"] != nil {
			if expires, parseErr := time.Parse(time.RFC3339Nano, resourcewire.Time(row["planExpiresAt"])); parseErr == nil {
				plan.ExpiresAt = expires
			}
		}
		return plan, true, nil
	}
}

func (h handlers) invalidatePlan(user string) {
	if h.planCache != nil {
		h.planCache.Invalidate(user)
	}
}
