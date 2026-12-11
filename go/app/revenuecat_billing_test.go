package app

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/payments/revenuecat"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestRevenueCatBillingRouteBindsBuyer(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-revenuecat-billing.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	revenueCatBillingRouteBindsBuyer(t, pool)
}

func TestPostgreSQLRevenueCatBillingRouteBindsBuyer(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open the PostgreSQL RevenueCat fixture")
	}
	revenueCatBillingRouteBindsBuyer(t, pool)
}

func revenueCatBillingRouteBindsBuyer(t *testing.T, pool database.Pool) {
	t.Helper()
	ctx := t.Context()
	now := time.Now().UTC()
	var queries atomic.Int32
	var expected atomic.Value
	expected.Store("")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queries.Add(1)
		receipt := expected.Load().(string)
		if receipt == "" || r.URL.EscapedPath() != "/v1/subscribers/"+url.QueryEscape(receipt) ||
			r.Header.Get("Authorization") != "Bearer go-route-revenuecat" {
			t.Error("unbound or incorrectly scoped subscriber lookup")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = fmt.Fprintf(w, `{"subscriber":{"original_app_user_id":%q,"entitlements":{"go-entitlement":{"product_identifier":"go-product"}},"subscriptions":{"go-product":{"store_transaction_id":"go-route-transaction","expires_date":%q}}}}`,
			receipt, now.AddDate(0, 0, 7).Format(time.RFC3339))
	}))
	defer server.Close()
	provider, err := revenuecat.New(revenuecat.Config{
		BaseURL: server.URL + "/v1", APIKey: "go-route-revenuecat",
		ResolveAppUserID: func(_ context.Context, buyer string) (string, error) { return "go-rc+" + buyer, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourcePayment},
		BillingProviders: map[string]payments.Verifier{"revenuecat": provider},
		BillingPlans:     []payments.Plan{{Key: "go-premium", Platform: "revenuecat", ProductID: "go-entitlement"}},
	})
	ownerToken, owner := f.signup("go-revenuecat-owner")
	otherToken, other := f.signup("go-revenuecat-other")
	receipt := "go-rc+" + owner
	expected.Store(receipt)
	payload := fmt.Sprintf(`{"receipt":%q,"planKey":"go-premium"}`, receipt)
	f.call(http.StatusBadRequest, http.MethodPost, "/api/users/"+other+"/verify-payment/revenuecat", otherToken, payload)
	if queries.Load() != 0 {
		t.Fatal("the route queried the vendor on behalf of a different authenticated account")
	}
	reply := f.call(http.StatusOK, http.MethodPost, "/api/users/"+owner+"/verify-payment/revenuecat", ownerToken, payload)
	if queries.Load() != 1 || !strings.Contains(reply.Body.String(), `"planKey":"go-premium"`) {
		t.Fatal("the authenticated owner did not receive the configured verified plan")
	}
	ledger, err := bond.Require[payments.RecordService](f.runtime.Registry(), payments.RecordCategory)
	if err != nil {
		t.Fatal("the application did not register the payment ledger")
	}
	stored, err := ledger.FindByTransaction(ctx, "revenuecat", "go-route-transaction")
	if err != nil || stored == nil || stored.UserID != owner || stored.ProductID != "go-product" || stored.Receipt == nil || *stored.Receipt != receipt ||
		stored.Data["customerId"] != receipt || stored.Data["appUserId"] != receipt || stored.Data["entitlementId"] != "go-entitlement" {
		t.Fatal("the transaction did not preserve its owner and trusted RevenueCat metadata")
	}
	subscription, ok := stored.Data["subscription"].(map[string]any)
	if !ok || subscription["store_transaction_id"] != "go-route-transaction" || subscription["expires_date"] != now.AddDate(0, 0, 7).Format(time.RFC3339) ||
		strings.Contains(reply.Body.String(), receipt) || strings.Contains(reply.Body.String(), "go-route-transaction") {
		t.Fatal("RevenueCat subscription data was lost or exposed outside the ledger")
	}
}
