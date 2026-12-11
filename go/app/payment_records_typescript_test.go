package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
)

func TestPublishedPaymentRecordsSharePostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_PAYMENT_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript payment record and database providers")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published payment record provider")
	}
	for _, schema := range []string{"Go", "Published"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedPaymentRecords(t, fixture, schema == "Published") })
	}
}

func verifyPublishedPaymentRecords(t *testing.T, fixture string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated payment ledger database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		file := filepath.Join(fixture, "node_modules", "@molecule", "api-resource-payment", "src", "__setup__", "payments.sql")
		ddl, err := os.ReadFile(file)
		if err != nil {
			t.Fatal("could not read the published payment schema")
		}
		if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
			t.Fatal("could not initialize the published payment schema")
		}
	}
	const rail = "go-fixture-processor"
	app := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourcePayment}})
	_, native := app.signup("go-native-payment-owner")
	_, foreign := app.signup("go-published-payment-owner")
	records, err := bond.Require[payments.RecordService](app.runtime.Registry(), payments.RecordCategory)
	if err != nil {
		t.Fatal("the application did not bond the payment ledger")
	}
	const existing = "go-existing-claim"
	record := payments.Record{UserID: native, Platform: rail, TransactionID: existing, ProductID: "go-plan", Data: map[string]any{"customerId": "go-native-billing"}}
	if err := records.Store(t.Context(), record); err != nil {
		t.Fatal("Go could not persist the original payment claim")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedPaymentRecordsProgram, native, foreign, rail, existing)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	var reference struct {
		Transaction, ID string
		Events          []analytics.Event
	}
	if err != nil || json.Unmarshal(output, &reference) != nil || !isID(reference.ID) || reference.Transaction != "go-published-claim" {
		t.Fatal("the published payment ledger did not complete its shared claims")
	}
	properties := analytics.Properties{"platformKey": rail, "productId": "go-plan"}
	if !reflect.DeepEqual(reference.Events, []analytics.Event{
		{Name: "payment.record_store_conflict", UserID: foreign, Properties: properties},
		{Name: "payment.record_stored", UserID: foreign, Properties: properties},
		{Name: "payment.record_store_failed", UserID: foreign, Properties: properties},
	}) {
		t.Fatal("the published ledger changed the direct record analytics contract")
	}
	fromNode, err := records.FindByTransaction(t.Context(), rail, reference.Transaction)
	if err != nil || fromNode == nil || fromNode.ID != reference.ID || fromNode.UserID != foreign || fromNode.ProductID != "go-plan" ||
		fromNode.Data["customerId"] != "go-published-billing" || fromNode.Data["premium"] != true {
		t.Fatal("Go did not read the published transaction and its decoded metadata")
	}
	if owner, err := records.FindByCustomerData(t.Context(), rail, "customerId", "go-published-billing"); err != nil || owner != foreign {
		t.Fatal("Go did not resolve the published account using its provider metadata")
	}
	record.TransactionID = reference.Transaction
	if err := records.Store(t.Context(), record); !errors.Is(err, payments.ErrRecordConflict) {
		t.Fatal("Go allowed ownership of a published transaction to be reassigned")
	}
	if err := records.DeleteByUser(t.Context(), foreign); err != nil {
		t.Fatal("Go could not delete the published user's ledger records")
	}
	if deleted, err := records.FindByTransaction(t.Context(), rail, reference.Transaction); err != nil || deleted != nil {
		t.Fatal("the published ledger entry survived Go account cleanup")
	}
	if retained, err := records.FindByTransaction(t.Context(), rail, existing); err != nil || retained == nil || retained.UserID != native {
		t.Fatal("account cleanup removed another user's payment record")
	}
}

const publishedPaymentRecordsProgram = `
import assert from 'node:assert/strict';
import {setProvider as setAnalytics} from '@molecule/api-analytics';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {paymentRecordService,PaymentRecordConflictError} from '@molecule/api-resource-payment';
const [native,foreign,platformKey,existing]=process.argv.slice(1);
const pool=createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const events=[];
setAnalytics({async track({name,userId,properties}){
  if (name.startsWith('payment.record_')) events.push({name,userId,properties});
}});
try {
  const record=await paymentRecordService.findByTransaction(platformKey,existing);
  assert.equal(record.userId,native);
  assert.equal(record.data.customerId,'go-native-billing');
  assert.deepEqual(await paymentRecordService.findByCustomerData(platformKey,'customerId','go-native-billing'),{userId:native});
  await assert.rejects(paymentRecordService.store({userId:foreign,platformKey,productId:'go-plan',transactionId:existing}),PaymentRecordConflictError);
  const transaction='go-published-claim';
  await paymentRecordService.store({userId:foreign,platformKey,productId:'go-plan',transactionId:transaction,
    data:{customerId:'go-published-billing',premium:true}});
  const owned=await paymentRecordService.findByUserId(foreign,platformKey);
  assert.equal(owned.transactionId,transaction);
  const invalid={};
  invalid.cycle=invalid;
  await assert.rejects(paymentRecordService.store({userId:foreign,platformKey,productId:'go-plan',transactionId:'go-invalid-claim',data:invalid}),TypeError);
  process.stdout.write(JSON.stringify({transaction,id:owned.id,events}));
} finally {
  await pool.end();
}
`
