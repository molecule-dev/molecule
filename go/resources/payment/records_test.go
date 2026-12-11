package payment

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestPlanCatalogParity(t *testing.T) {
	auto := true
	catalog, err := NewCatalog(
		payments.Plan{
			Key:          "proMonthly",
			Platform:     "stripe",
			ProductID:    "prod_pro",
			PriceIDs:     []string{"price_pro_m"},
			Alias:        "invalid-alias",
			Period:       "invalid-period",
			Price:        "$10",
			AutoRenews:   &auto,
			Title:        "Pro",
			Description:  "Pro tier",
			Capabilities: map[string]bool{"premium": true},
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	// Unknown alias/period degrade to empty string matching TS planService.registerPlans.
	got, ok := catalog.FindByKey("proMonthly")
	if !ok || got.Alias != "" || got.Period != "" || !got.Capabilities["premium"] {
		t.Fatalf("alias/period normalization mismatch: %+v", got)
	}
	// FindByProductID matches both ProductID and PriceIDs, and rejects empty string.
	if _, ok := catalog.FindByProductID(""); ok {
		t.Fatal("FindByProductID accepted empty identifier")
	}
	if p, ok := catalog.FindByProductID("prod_pro"); !ok || p.Key != "proMonthly" {
		t.Fatalf("FindByProductID did not match productId: %+v %v", p, ok)
	}
	if p, ok := catalog.FindByProductID("price_pro_m"); !ok || p.Key != "proMonthly" {
		t.Fatalf("FindByProductID did not match priceId: %+v %v", p, ok)
	}
	// Re-registering the same planKey replaces it cleanly.
	if err := catalog.Register(payments.Plan{
		Key:          "proMonthly",
		Platform:     "stripe",
		ProductID:    "prod_pro_v2",
		PriceIDs:     []string{"price_pro_m_v2"},
		Alias:        "monthly",
		Period:       "month",
		Capabilities: map[string]bool{"premium": true},
	}); err != nil {
		t.Fatalf("re-registering same planKey failed: %v", err)
	}
	if _, ok := catalog.FindByIdentifier("stripe", "price_pro_m"); ok {
		t.Fatal("stale price ID remained indexed after plan replacement")
	}
	if p, ok := catalog.FindByIdentifier("stripe", "price_pro_m_v2"); !ok || p.Alias != "monthly" || p.Period != "month" {
		t.Fatalf("updated plan not indexed: %+v %v", p, ok)
	}
	// Invalid keys / missing identifiers rejected.
	if err := catalog.Register(payments.Plan{Key: "", Platform: "stripe", ProductID: "x"}); err == nil {
		t.Fatal("empty planKey with provider IDs was accepted")
	}
	if err := catalog.Register(payments.Plan{Key: "broken", Platform: "stripe"}); err == nil {
		t.Fatal("paid plan without productId or priceIds was accepted")
	}
	// Non-leap year PeriodTime.
	nonLeap := time.Date(2025, 3, 1, 0, 0, 0, 0, time.UTC)
	if y := PeriodTime("year", nonLeap); y != (365*24*time.Hour).Milliseconds() || PeriodTime("month", nonLeap) != (y+6)/12 {
		t.Fatalf("non-leap PeriodTime mismatch: year=%d", y)
	}
}

func TestPaymentLedgerContract(t *testing.T) {
	if _, err := NewLedger(nil, nil, nil); err == nil {
		t.Fatal("NewLedger accepted nil store/query")
	}
	if ResourceName != "Payment" || TableName != "payments" {
		t.Fatalf("unexpected resource constants: %q %q", ResourceName, TableName)
	}

	ctx := t.Context()
	pool, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "payment-ledger.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	for _, stmt := range []string{
		`CREATE TABLE "payments" (
			"id" UUID PRIMARY KEY NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
			"userId" UUID NOT NULL, "transactionId" TEXT, "productId" TEXT NOT NULL,
			"platformKey" TEXT NOT NULL DEFAULT '', "data" JSONB, "receipt" TEXT
		)`,
		`CREATE UNIQUE INDEX "payments_platformKey_transactionId_unique" ON "payments" ("platformKey", "transactionId")`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}

	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	store := pool.(database.Stores).DataStore()
	ledger, err := NewLedger(store, pool, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}

	userA, userB := uuid.New(), uuid.New()
	// Incomplete record and non-JSON data rejected.
	if err := ledger.Store(ctx, payments.Record{UserID: "not-a-uuid", Platform: "stripe", TransactionID: "tx_1", ProductID: "prod_1"}); err == nil {
		t.Fatal("invalid userId accepted")
	}
	if err := ledger.Store(ctx, payments.Record{UserID: userA, Platform: "stripe", TransactionID: "tx_bad", ProductID: "prod_1", Data: map[string]any{"bad": math.NaN()}}); err == nil {
		t.Fatal("non-JSON data accepted")
	}

	// Store with nil Data defaults to {} and enforces UNIQUE(platformKey, transactionId).
	receipt := "secret-receipt-token"
	if err := ledger.Store(ctx, payments.Record{
		UserID: userA, Platform: "stripe", TransactionID: "tx_first", ProductID: "prod_1", Receipt: &receipt,
	}); err != nil {
		t.Fatalf("Store failed: %v", err)
	}
	conflictErr := ledger.Store(ctx, payments.Record{
		UserID: userB, Platform: "stripe", TransactionID: "tx_first", ProductID: "prod_1",
	})
	var conflict *RecordConflictError
	if !errors.Is(conflictErr, payments.ErrRecordConflict) || !errors.As(conflictErr, &conflict) || conflict.PlatformKey != "stripe" {
		t.Fatalf("duplicate transaction did not return RecordConflictError: %v", conflictErr)
	}
	if strings.Contains(conflict.Error(), "tx_first") {
		t.Fatal("RecordConflictError.Error() leaked transaction ID")
	}
	if raw, _ := json.Marshal(conflict); strings.Contains(string(raw), "tx_first") {
		t.Fatal("RecordConflictError JSON leaked transaction ID")
	}

	// FindByTransaction empty args return nil, nil; valid args return stored record.
	if rec, err := ledger.FindByTransaction(ctx, "", "tx_first"); err != nil || rec != nil {
		t.Fatalf("empty platform returned %+v %v", rec, err)
	}
	rec, err := ledger.FindByTransaction(ctx, "stripe", "tx_first")
	if err != nil || rec == nil || rec.UserID != userA || rec.Receipt == nil || *rec.Receipt != receipt {
		t.Fatalf("FindByTransaction mismatch: %+v %v", rec, err)
	}

	// Second record with later timestamp wins FindByUser.
	now = now.Add(time.Minute)
	if err := ledger.Store(ctx, payments.Record{
		UserID: userA, Platform: "stripe", TransactionID: "tx_second", ProductID: "prod_2",
		Data: map[string]any{"customerId": "cus_123"},
	}); err != nil {
		t.Fatal(err)
	}
	latest, err := ledger.FindByUser(ctx, userA, "stripe")
	if err != nil || latest == nil || latest.TransactionID != "tx_second" {
		t.Fatalf("FindByUser did not return latest record: %+v %v", latest, err)
	}
	if got, err := ledger.FindByUser(ctx, "bad-uuid", "stripe"); err != nil || got != nil {
		t.Fatalf("FindByUser with invalid uuid returned %+v %v", got, err)
	}

	// FindByCustomerData resolves exact match, rejects unsafe key names, and flags ambiguity.
	if uid, err := ledger.FindByCustomerData(ctx, "stripe", "customerId", "cus_123"); err != nil || uid != userA {
		t.Fatalf("FindByCustomerData mismatch: %q %v", uid, err)
	}
	if uid, err := ledger.FindByCustomerData(ctx, "stripe", "bad'key", "cus_123"); err != nil || uid != "" {
		t.Fatalf("unsafe customer data key was not ignored: %q %v", uid, err)
	}
	if err := ledger.Store(ctx, payments.Record{
		UserID: userB, Platform: "stripe", TransactionID: "tx_b", ProductID: "prod_2",
		Data: map[string]any{"customerId": "cus_123"},
	}); err != nil {
		t.Fatal(err)
	}
	if uid, err := ledger.FindByCustomerData(ctx, "stripe", "customerId", "cus_123"); uid != "" || !errors.Is(err, payments.ErrRecordConflict) {
		t.Fatalf("ambiguous customerId did not return ErrRecordConflict: %q %v", uid, err)
	}

	// DeleteByUser removes only target user's records.
	if err := ledger.DeleteByUser(ctx, "bad-uuid"); err != nil {
		t.Fatalf("DeleteByUser invalid uuid errored: %v", err)
	}
	if err := ledger.DeleteByUser(ctx, userA); err != nil {
		t.Fatal(err)
	}
	if rec, err := ledger.FindByUser(ctx, userA, "stripe"); err != nil || rec != nil {
		t.Fatalf("userA records survived DeleteByUser: %+v %v", rec, err)
	}
	if rec, err := ledger.FindByUser(ctx, userB, "stripe"); err != nil || rec == nil {
		t.Fatalf("userB records were wrongly deleted: %+v %v", rec, err)
	}
}
