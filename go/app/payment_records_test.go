package app

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/payment"
)

func TestSQLitePaymentRecords(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-payment-records.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite payment records fixture")
	}
	paymentRecords(t, pool)
}

func TestPostgreSQLPaymentRecords(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL payment records fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	paymentRecords(t, pool)
}

func paymentRecords(t *testing.T, pool database.Pool) {
	// The TypeScript billing table's original keys and JSON column work as-is.
	if _, err := pool.Exec(t.Context(), strings.Replace(paymentRecordSchema[0], ` REFERENCES "users" ("id") ON DELETE CASCADE`, "", 1)); err != nil {
		t.Fatal("could not initialize the legacy billing table")
	}
	captured := &capturedAnalytics{events: make(chan analytics.Event, 16)}
	f := newResourceFixture(t, Config{Database: pool, Analytics: captured, Resources: []Resource{ResourceUser, ResourcePayment}, BillingPlans: []payments.Plan{
		{Key: "go-premium", Platform: "stripe", ProductID: "go-product", PriceIDs: []string{"go-price"}, Capabilities: map[string]bool{"premium": true}},
	}})
	plans, err := bond.Require[payments.PlanService](f.runtime.Registry(), payments.PlanCategory)
	if err != nil {
		t.Fatal("app could not resolve the trusted plan catalog")
	}
	if price, ok := plans.FindByIdentifier("stripe", "go-price"); !ok || price.Key != "go-premium" || !price.Capabilities["premium"] {
		t.Fatal("the provider price identifier did not select the configured plan")
	}
	if _, ok := plans.FindByIdentifier("different-provider", "go-price"); ok {
		t.Fatal("the plan key was resolved using an unrelated payment rail")
	}
	records, err := bond.Require[payments.RecordService](f.runtime.Registry(), payments.RecordCategory)
	if err != nil {
		t.Fatal("app could not resolve the payment ledger")
	}
	firstToken, first := f.signup("go-payment-first")
	otherToken, other := f.signup("go-payment-other")
	receipt := "go-record-test-receipt"
	store := func(user, platform, transaction, customer string) error {
		return records.Store(t.Context(), payments.Record{UserID: user, Platform: platform, TransactionID: transaction, ProductID: "go-product",
			Data: map[string]any{"customerId": customer, "other": false}, Receipt: &receipt})
	}
	winners := make(chan string, 2)
	var wg sync.WaitGroup
	for _, user := range []string{first, other} {
		wg.Go(func() {
			err := store(user, "stripe", "go-transaction", "go-customer")
			if err == nil {
				winners <- user
			} else {
				var conflict *payment.RecordConflictError
				var uniqueness *database.UniqueViolation
				if !errors.Is(err, payments.ErrRecordConflict) || !errors.As(err, &conflict) || !errors.As(err, &uniqueness) ||
					conflict.PlatformKey != "stripe" || conflict.TransactionID != "go-transaction" || strings.Contains(conflict.Error(), conflict.TransactionID) {
					t.Error("concurrent payment claim did not return a typed, redacted conflict")
				}
			}
		})
	}
	wg.Wait()
	if len(winners) != 1 {
		t.Fatal("the same provider transaction was not assigned to a single owner")
	}
	winner := <-winners
	loser, ownerToken := other, firstToken
	if winner == other {
		loser, ownerToken = first, otherToken
	}
	row, err := records.FindByTransaction(t.Context(), "stripe", "go-transaction")
	if err != nil || row == nil || !isID(row.ID) || row.UserID != winner || row.Data["customerId"] != "go-customer" || row.Receipt == nil {
		t.Fatal("the winning claim could not be read with its existing data and identity")
	}
	if encoded, err := json.Marshal(row); err != nil || strings.Contains(string(encoded), receipt) {
		t.Fatal("encoding a record leaked its private receipt")
	}
	if customer, err := records.FindByCustomerData(t.Context(), "stripe", "customerId", "go-customer"); err != nil || customer != winner {
		t.Fatal("the provider customer could not resolve the payment owner")
	}
	if err := store(loser, "go-alt-provider", "go-transaction", "go-customer"); err != nil {
		t.Fatal("unrelated providers could not reuse their own opaque transaction identity")
	}
	if err := store(loser, "stripe", "go-different-transaction", "go-customer"); err != nil {
		t.Fatal("could not initialize the ambiguous legacy billing fixture")
	}
	if owner, err := records.FindByCustomerData(t.Context(), "stripe", "customerId", "go-customer"); owner != "" || !errors.Is(err, payments.ErrRecordConflict) {
		t.Fatal("an ambiguous customer lookup chose an account")
	}
	if latest, err := records.FindByUser(t.Context(), loser, "stripe"); err != nil || latest == nil || latest.TransactionID != "go-different-transaction" {
		t.Fatal("user scope and provider filter did not select the correct payment record")
	}
	if err := records.Store(t.Context(), payments.Record{UserID: loser, Platform: "stripe", TransactionID: "go-invalid-record",
		ProductID: "go-product", Data: map[string]any{"privateValue": math.NaN()}, Receipt: &receipt}); err == nil {
		t.Fatal("a record with non-JSON payment data was stored")
	}
	f.call(200, "DELETE", "/api/users/"+winner, ownerToken, "")
	if row, err := records.FindByTransaction(t.Context(), "stripe", "go-transaction"); err != nil || row != nil {
		t.Fatal("account deletion did not remove the legacy payment row")
	}
	if err := records.DeleteByUser(t.Context(), loser); err != nil {
		t.Fatal("user payment records could not be deleted")
	}
	if row, err := records.FindByUser(t.Context(), loser, "go-alt-provider"); err != nil || row != nil {
		t.Fatal("user payment records survived deletion")
	}
	if err := f.runtime.Close(); err != nil {
		t.Fatal("the app did not drain payment record analytics")
	}
	close(captured.events)
	type occurrence struct{ event, owner, platform string }
	actual := make(map[occurrence]int)
	for event := range captured.events {
		if !strings.HasPrefix(event.Name, "payment.record_") {
			continue
		}
		platform, ok := event.Properties["platformKey"].(string)
		if !ok || len(event.Properties) != 2 || event.Properties["productId"] != "go-product" {
			t.Fatal("payment analytics exposed fields outside the public record event")
		}
		actual[occurrence{event.Name, event.UserID, platform}]++
	}
	want := map[occurrence]int{
		{"payment.record_stored", winner, "stripe"}:         1,
		{"payment.record_stored", loser, "stripe"}:          1,
		{"payment.record_stored", loser, "go-alt-provider"}: 1,
		{"payment.record_store_conflict", loser, "stripe"}:  1,
		{"payment.record_store_failed", loser, "stripe"}:    1,
	}
	if !reflect.DeepEqual(actual, want) {
		t.Fatal("payment ledger analytics missed a stored, conflicting, or failed record")
	}
}
