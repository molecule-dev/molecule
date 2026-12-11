package capture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestCaptureRefusesNativeStoreOperations(t *testing.T) {
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	const opaque = "go-fixture-native-proof"
	const product = "go-fixture-product"
	ctx := t.Context()
	_, receiptErr := provider.VerifyReceipt(ctx, opaque, product)
	_, purchaseErr := provider.VerifyPurchase(ctx, opaque, product)
	_, notificationErr := provider.ParseNotification(ctx, map[string]any{"proof": opaque})
	operations := provider.Snapshot().Operations
	if len(operations) != 3 {
		t.Fatal("the capture provider did not record all refused store operations")
	}
	type refusal struct {
		Method, Key, Outcome, Reference string
		Status                          int
	}
	actual := make([]refusal, 0, len(operations))
	for index, err := range []error{receiptErr, purchaseErr, notificationErr} {
		op := operations[index]
		var tagged *CaptureError
		if !errors.Is(err, ErrUnsupported) || !errors.As(err, &tagged) || !strings.Contains(err.Error(), op.Method) ||
			strings.Contains(err.Error(), opaque) || strings.Contains(op.Reference, opaque) || op.Outcome != "refused" {
			t.Fatal("a refused store operation lost its typed error or exposed the opaque proof")
		}
		actual = append(actual, refusal{op.Method, tagged.ErrorKey(), op.Outcome, op.Reference, tagged.StatusCode()})
	}
	t.Run("published", func(t *testing.T) {
		reference := os.Getenv("MOLECULE_TEST_PAYMENT_CAPTURE_NODE_DIR")
		if reference == "" {
			t.Skip("requires the pinned published TypeScript payments capture provider")
		}
		const script = `
import assert from 'node:assert/strict';
import {createPaymentsCaptureProvider,PaymentsCaptureLedger} from '@molecule/api-payments-capture';
const provider = createPaymentsCaptureProvider({ledger: new PaymentsCaptureLedger()});
const [proof,product] = process.argv.slice(1);
const refusals = [];
for (const [name,args] of [['verifyReceipt',[proof,product]], ['verifyPurchase',[proof,product]], ['parseNotification',[{proof}]]]) {
  const error = await provider[name](...args).then(()=>null,(error)=>error);
  assert.ok(error.message.includes(name) && !error.message.includes(proof));
  const op = provider.getCaptured().operations.at(-1);
  assert.ok(!JSON.stringify(op).includes(proof));
  refusals.push({Method:op.method, Key:error.errorKey, Outcome:op.outcome, Reference:op.args.productId ?? '', Status:error.statusCode});
}
process.stdout.write(JSON.stringify(refusals));
`
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, opaque, product)
		command.Dir = reference
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var expected []refusal
		if err != nil || json.Unmarshal(output, &expected) != nil || !reflect.DeepEqual(actual, expected) {
			t.Fatal("the Go and published Capture providers refused or recorded different store operations")
		}
	})
}

func TestPublishedTypeScriptCaptureWebhookContract(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_PAYMENT_CAPTURE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript payments capture provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	const fixtureKey = "go-synthetic-capture-signature-fixture"
	const payload = `{"id":"go-capture-event","type":"customer.subscription.updated","data":{"object":{"id":"go-subscription","status":"trialing","customer":"go-customer","cancel_at_period_end":true,"current_period_end":1760000000,"items":{"data":[{"current_period_end":1761234567,"price":{"product":"go-capture-product","id":"go-capture-price"}}]}}}}`
	now := time.Unix(1750000000, 0).UTC()
	const program = `
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir,payload] = process.argv.slice(1);
const {signCaptureWebhookPayload,verifyCaptureWebhookSignature,parseCaptureWebhookEvent} = await import(
  pathToFileURL(join(dir,'node_modules','@molecule','api-payments-capture','dist','index.js')));
const key = process.env.GO_CAPTURE_FIXTURE_KEY;
const now = 1750000000000;
const signature = signCaptureWebhookPayload(payload,key,now/1000);
const validate = (value,header,when) => verifyCaptureWebhookSignature(value,header,key,{now:when});
const event = JSON.parse(payload);
const invoice = {type:'invoice.payment_succeeded'};
const deleted = {...event,type:'customer.subscription.deleted'};
const withPeriod = (status, period) => ({...event,data:{object:{...event.data.object,status,
  items:{data:[{...event.data.object.items.data[0],current_period_end:period}]}}}});
const states = [event,deleted,invoice,withPeriod('active',0),withPeriod('active',null),
  withPeriod('active',-1),withPeriod('pending',undefined),withPeriod('expired',undefined)].map(parseCaptureWebhookEvent);
process.stdout.write(JSON.stringify({signature,states,
  valid:[validate(payload,signature,now),validate(payload,signature+',v1=invalid',now+300000),
    validate(payload,signature,now+301000),validate(payload+' ',signature,now),validate(payload,'',now)]}));
`
	cmd := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", program, reference, payload)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_CAPTURE_FIXTURE_KEY=" + fixtureKey}
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("published TypeScript payments capture helper failed: %v", err)
	}
	type comparison struct {
		Signature string
		States    []ParsedWebhookEvent
		Valid     []bool
	}
	var want comparison
	if json.Unmarshal(output, &want) != nil || want.Signature == "" || len(want.States) != 8 || len(want.Valid) != 5 {
		t.Fatal("published TypeScript payment helper returned an incomplete fixture")
	}
	var envelope struct {
		Type string
		Data struct{ Object json.RawMessage }
	}
	if err := json.Unmarshal([]byte(payload), &envelope); err != nil {
		t.Fatal(err)
	}
	goOutput := comparison{Signature: SignWebhookPayload([]byte(payload), fixtureKey, now)}
	events := []payments.Webhook{
		{Type: envelope.Type, Data: envelope.Data.Object},
		{Type: "customer.subscription.deleted", Data: envelope.Data.Object},
		{Type: "invoice.payment_succeeded"},
	}
	for _, variant := range []struct{ status, periodField string }{
		{"active", `"current_period_end":0,`},
		{"active", `"current_period_end":null,`},
		{"active", `"current_period_end":-1,`},
		{"pending", ""},
		{"expired", ""},
	} {
		object := fmt.Sprintf(`{"customer":"go-customer","status":%q,"cancel_at_period_end":true,"current_period_end":1760000000,
			"items":{"data":[{%s"price":{"product":"go-capture-product","id":"go-capture-price"}}]}}`, variant.status, variant.periodField)
		events = append(events, payments.Webhook{Type: envelope.Type, Data: json.RawMessage(object)})
	}
	for _, event := range events {
		result, err := ParseWebhookEvent(event)
		if err != nil {
			t.Fatal("Go could not normalize its synthetic payment webhook")
		}
		goOutput.States = append(goOutput.States, result)
	}
	validate := func(value, header string, at time.Time) bool {
		return VerifyWebhookSignature([]byte(value), header, fixtureKey, at, DefaultWebhookTolerance)
	}
	goOutput.Valid = []bool{validate(payload, goOutput.Signature, now),
		validate(payload, goOutput.Signature+",v1=invalid", now.Add(300*time.Second)),
		validate(payload, goOutput.Signature, now.Add(301*time.Second)), validate(payload+" ", goOutput.Signature, now), validate(payload, "", now)}
	if !reflect.DeepEqual(goOutput, want) {
		t.Fatal("Go and the published TypeScript helper differed on webhook signatures, freshness or normalization")
	}
}

func TestPublishedTypeScriptCaptureEntitlementLifecycle(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_PAYMENT_CAPTURE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript payments capture provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	const script = `
import assert from 'node:assert/strict';
import {createPaymentsCaptureProvider, PaymentsCaptureLedger} from '@molecule/api-payments-capture';
let now = Date.UTC(2026,9,7,12,0,0);
const ledger = new PaymentsCaptureLedger();
const p = createPaymentsCaptureProvider({ledger,now:()=>now,autoCompleteCheckout:false,strictCatalog:true,catalog:{
  'price_go-monthly':{productId:'prod_go-base',interval:'month',currency:'eur',unitAmount:1600},
  'price_go-yearly':{productId:'prod_go-plus',interval:'year',currency:'eur',unitAmount:1600},
}});
const userId = 'go-published-capture-buyer';
const input = {userId,newProductId:'price_go-monthly',quantity:2};
assert.equal(await p.createPortalSession({userId}),null);
assert.deepEqual(await p.updateSubscription({userId,newProductId:'price_go-absent'}),{updated:false});
const first = await p.updateSubscription(input);
assert.equal(first.updated,false);
assert.equal(typeof first.checkoutUrl,'string');
const [checkout] = p.getCaptured().checkoutSessions;
assert.equal(await p.verifySubscription(checkout.id),null);
assert.deepEqual(await p.updateSubscription(input),first);
now += 300000;
const second = await p.updateSubscription(input);
assert.notEqual(second.checkoutUrl,first.checkoutUrl);
const [,current] = p.getCaptured().checkoutSessions;
const paid = p.completeCheckout(current.id);
assert.equal(paid.status,'complete');
const changed = await p.updateSubscription({...input,newProductId:'price_go-yearly'});
assert.equal(changed.updated,true);
const entitlement = await p.verifySubscription(current.id);
assert.equal(entitlement.data.viaCheckoutSession,true);
assert.ok(await p.createPortalSession({userId}));
assert.equal(await p.createPortalSession({userId:'go-unrelated'}),null);
assert.equal(await p.cancelSubscription({userId:'go-unrelated'}),false);
p.failRenewal(paid.subscriptionId);
assert.equal(await p.verifySubscription(current.id),null);
assert.deepEqual(await p.updateSubscription(input),{updated:false});
const renewed = p.renewSubscription(paid.subscriptionId);
assert.equal(renewed.status,'active');
assert.equal(await p.cancelSubscription({userId}),true);
const canceling = await p.verifySubscription(current.id);
assert.equal(canceling.autoRenews,false);
now = renewed.currentPeriodEnd * 1000;
assert.equal(await p.verifySubscription(current.id),null);
const snap = p.getCaptured();
process.stdout.write(JSON.stringify({productId:entitlement.productId,priceId:entitlement.priceId,
  expiresAt:changed.subscription.expiresAt,renewedUntil:canceling.expiresAt,autoRenews:canceling.autoRenews,
  checkouts:snap.checkoutSessions.map(row=>row.status),subscriptions:snap.subscriptions.map(row=>row.status),
  portals:snap.portalSessions.length}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	cmd.Dir = reference
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "APP_ORIGIN=https://example.test"}
	output, err := cmd.Output()
	type outcome struct {
		ProductID, PriceID, ExpiresAt, RenewedUntil string
		AutoRenews                                  bool
		Checkouts, Subscriptions                    []string
		Portals                                     int
	}
	var want outcome
	if err != nil || json.Unmarshal(output, &want) != nil || len(want.Checkouts) != 2 || want.Portals != 1 {
		t.Fatal("the published capture provider did not finish its synthetic entitlement workflow")
	}
	p, now := captureFixture(t, true)
	input := UserSubscriptionUpdate{UserID: "go-published-capture-buyer", NewProductID: "price_go-monthly", Quantity: 2}
	if portal, err := p.CreateUserPortal(ctx, input.UserID, ""); err != nil || portal != nil {
		t.Fatal("the first portal lookup created a customer")
	}
	if missing, err := p.UpdateUserSubscription(ctx, UserSubscriptionUpdate{UserID: input.UserID, NewProductID: "price_go-absent"}); err != nil || missing != (UserSubscriptionResult{}) {
		t.Fatal("capture accepted an unknown fixture price")
	}
	first, err := p.UpdateUserSubscription(ctx, input)
	if err != nil || first.Updated || first.CheckoutURL == "" {
		t.Fatal("capture did not create the first test checkout")
	}
	initial := p.Snapshot()
	if len(initial.Checkouts) != 1 {
		t.Fatal("capture did not persist the open checkout")
	}
	if _, err := p.VerifyPayment(ctx, payments.Proof{Reference: initial.Checkouts[0].ID}); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("the open checkout conferred an entitlement")
	}
	if retry, err := p.UpdateUserSubscription(ctx, input); err != nil || retry != first {
		t.Fatal("capture did not reuse an open checkout")
	}
	*now = now.Add(5 * time.Minute)
	second, err := p.UpdateUserSubscription(ctx, input)
	if err != nil || second.Updated || second.CheckoutURL == "" || second.CheckoutURL == first.CheckoutURL {
		t.Fatal("capture reused an expired checkout")
	}
	checkouts := p.Snapshot().Checkouts
	if len(checkouts) != 2 {
		t.Fatal("capture did not create the replacement checkout")
	}
	paid, err := p.CompleteCheckout(checkouts[1].ID, true)
	if err != nil || paid.Status != "complete" || paid.SubscriptionID == "" {
		t.Fatal("capture did not grant the synthetic paid subscription")
	}
	changed, err := p.UpdateUserSubscription(ctx, UserSubscriptionUpdate{UserID: input.UserID, NewProductID: "price_go-yearly", Quantity: 2})
	if err != nil || !changed.Updated || changed.Subscription == nil {
		t.Fatal("capture did not apply the paid plan change")
	}
	proof := payments.Proof{Reference: paid.ID}
	entitlement, err := p.VerifyPayment(ctx, proof)
	if err != nil || !entitlement.ViaCheckout || entitlement.BuyerRef != input.UserID {
		t.Fatal("verification did not resolve its authenticated buyer")
	}
	if portal, err := p.CreateUserPortal(ctx, input.UserID, ""); err != nil || portal == nil {
		t.Fatal("capture did not create the buyer's portal")
	}
	if portal, err := p.CreateUserPortal(ctx, "go-unrelated", ""); err != nil || portal != nil {
		t.Fatal("an unrelated user received a portal")
	}
	if canceled, err := p.CancelUserSubscription(ctx, "go-unrelated"); err != nil || canceled {
		t.Fatal("an unrelated user canceled a subscription")
	}
	if _, err := p.FailRenewal(paid.SubscriptionID); err != nil {
		t.Fatal("capture failed to mark an unpaid renewal")
	}
	if _, err := p.VerifyPayment(ctx, proof); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("an unpaid renewal retained an entitlement")
	}
	if blocked, err := p.UpdateUserSubscription(ctx, input); err != nil || blocked != (UserSubscriptionResult{}) {
		t.Fatal("an unpaid buyer was offered a second plan")
	}
	renewed, err := p.RenewSubscription(paid.SubscriptionID)
	if err != nil || renewed.Status != payments.Active {
		t.Fatal("capture failed to restore a paid renewal")
	}
	if canceled, err := p.CancelUserSubscription(ctx, input.UserID); err != nil || !canceled {
		t.Fatal("capture did not schedule cancellation for the buyer")
	}
	canceling, err := p.VerifyPayment(ctx, proof)
	if err != nil || canceling.ExpiresAt == nil || canceling.AutoRenews == nil {
		t.Fatal("cancellation dropped entitlement before the paid period ended")
	}
	*now = renewed.PeriodEnd
	if _, err := p.VerifyPayment(ctx, proof); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("an expired subscription retained an entitlement")
	}
	snapshot := p.Snapshot()
	got := outcome{ProductID: entitlement.ProductID, PriceID: entitlement.PriceID, ExpiresAt: changed.Subscription.ExpiresAt,
		RenewedUntil: canceling.ExpiresAt.UTC().Format("2006-01-02T15:04:05.000Z"), AutoRenews: *canceling.AutoRenews, Portals: len(snapshot.PortalSessions)}
	for _, row := range snapshot.Checkouts {
		got.Checkouts = append(got.Checkouts, row.Status)
	}
	for _, row := range snapshot.Subscriptions {
		got.Subscriptions = append(got.Subscriptions, string(row.Status))
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("synthetic entitlement lifecycle differed: Go %+v, TypeScript %+v", got, want)
	}
}

func TestPublishedTypeScriptCaptureCardAndRefund(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_PAYMENT_CAPTURE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript payments capture provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the pinned TypeScript fixture")
	}
	const script = `
import assert from 'node:assert/strict';
import {createPaymentsCaptureProvider, PaymentsCaptureLedger} from '@molecule/api-payments-capture';
const p = createPaymentsCaptureProvider({ledger:new PaymentsCaptureLedger(), now:()=>Date.UTC(2026,9,7,12), strictCatalog:true,
  catalog:{'price_go-monthly':{productId:'prod_go-base',interval:'month',currency:'eur',unitAmount:1600}}});
const userId = 'go-card-refund-fixture';
await assert.rejects(p.createSetupIntent({customerId:'cus_go-missing'}));
assert.equal(await p.getPaymentMethod('pm_go-missing'),null);
const setup = await p.createSetupIntent({metadata:{userId,'go-suite':'go-card-refund'}});
assert.ok(setup.clientSecret.endsWith('_secret_capture'));
const card = p.confirmSetupIntent(setup.id);
assert.equal(card.customerId, setup.customerId);
assert.throws(()=>p.confirmSetupIntent(setup.id));
assert.equal(await p.detachPaymentMethod(card.id),true);
assert.equal(await p.detachPaymentMethod(card.id),false);
const detached = await p.getPaymentMethod(card.id);
assert.equal(detached.customerId,undefined);
await p.updateSubscription({userId,newProductId:'price_go-monthly',quantity:3});
const [checkout] = p.getCaptured().checkoutSessions;
assert.equal(checkout.customerId,setup.customerId);
const partiallyRefunded = p.refund({subscriptionId:checkout.subscriptionId,amount:400,reason:'go-partial',cancelSubscription:false});
assert.ok(await p.verifySubscription(checkout.id));
const fullyRefunded = p.refund({subscriptionId:checkout.subscriptionId,reason:'go-full'});
assert.equal(await p.verifySubscription(checkout.id),null);
await assert.rejects(p.verifyReceipt('go-fake-store-receipt','prod_go-base'));
const state = p.getCaptured();
process.stdout.write(JSON.stringify({brand:detached.brand,last4:detached.last4,month:detached.expMonth,year:detached.expYear,
  setup:state.setupIntents[0].status,checkout:checkout.status,subscription:state.subscriptions[0].status,
  partial:partiallyRefunded.amount,full:fullyRefunded.amount,currency:fullyRefunded.currency,
  operations:state.operations.map(({method,outcome})=>[method,outcome]),
  canceled:[partiallyRefunded.canceledSubscription,fullyRefunded.canceledSubscription]}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "APP_ORIGIN=https://example.test"}
	output, err := command.Output()
	type result struct {
		Brand, Last4, Setup, Checkout, Subscription, Currency string
		Month, Year, Partial, Full                            int64
		Canceled                                              []bool
		Operations                                            [][2]string
	}
	var published result
	if err != nil || json.Unmarshal(output, &published) != nil || len(published.Canceled) != 2 || len(published.Operations) != 10 {
		t.Fatal("the published capture provider did not finish the synthetic card and refund fixture")
	}
	p, clock := captureFixture(t, false)
	const userID = "go-card-refund-fixture"
	if _, err := p.CreateSetup(ctx, payments.SetupInput{CustomerID: "cus_go-missing"}); !errors.Is(err, ErrNotFound) {
		t.Fatal("Go accepted a setup without a known customer")
	}
	if _, err := p.Card(ctx, "pm_go-missing"); !errors.Is(err, payments.ErrMethodMissing) {
		t.Fatal("Go returned a saved card that does not exist")
	}
	setup, err := p.CreateSetup(ctx, payments.SetupInput{Metadata: map[string]string{"userId": userID, "go-suite": "go-card-refund"}})
	if err != nil || setup.CustomerID == "" || setup.LiveMode {
		t.Fatal("Go could not create the synthetic setup")
	}
	card, err := p.ConfirmSetup(setup.ID, payments.Card{})
	if err != nil || card.CustomerID != setup.CustomerID {
		t.Fatal("Go did not bind the saved card to the customer")
	}
	if _, err := p.ConfirmSetup(setup.ID, payments.Card{}); !errors.Is(err, ErrInvalidState) {
		t.Fatal("a completed setup created another saved card")
	}
	if err := p.DetachCard(ctx, card.ID); err != nil {
		t.Fatal("Go did not detach the saved card")
	}
	if err := p.DetachCard(ctx, card.ID); !errors.Is(err, payments.ErrMethodMissing) {
		t.Fatal("a detached card could be detached again")
	}
	detached, err := p.Card(ctx, card.ID)
	if err != nil || detached.CustomerID != "" {
		t.Fatal("the detached card retained its customer association")
	}
	if _, err := p.UpdateUserSubscription(ctx, UserSubscriptionUpdate{UserID: userID, NewProductID: "price_go-monthly", Quantity: 3}); err != nil {
		t.Fatal("Go could not create the paid test checkout")
	}
	state := p.Snapshot()
	if len(state.Checkouts) != 1 || len(state.Setups) != 1 || state.Checkouts[0].CustomerID != setup.CustomerID {
		t.Fatal("the checkout did not reuse the saved-card customer")
	}
	checkout := state.Checkouts[0]
	partialAmount, retainPlan := int64(400), false
	partial, err := p.Refund(RefundInput{SubscriptionID: checkout.SubscriptionID, Amount: &partialAmount, Reason: "go-partial", CancelSubscription: &retainPlan})
	if err != nil || partial.Amount == nil {
		t.Fatal("Go did not record the partial refund amount")
	}
	proof := payments.Proof{Reference: checkout.ID}
	if _, err := p.VerifyPayment(ctx, proof); err != nil {
		t.Fatal("the partial refund removed the retained plan")
	}
	full, err := p.Refund(RefundInput{SubscriptionID: checkout.SubscriptionID, Reason: "go-full"})
	if err != nil || full.Amount == nil {
		t.Fatal("Go did not record the catalog-based full refund amount")
	}
	if _, err := p.VerifyPayment(ctx, proof); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatal("the canceled plan kept granting an entitlement")
	}
	if _, err := p.VerifyPayment(ctx, payments.Proof{Receipt: "go-fake-store-receipt", ProductID: "prod_go-base"}); !errors.Is(err, ErrUnsupported) {
		t.Fatal("the capture provider accepted a native store receipt")
	}
	subscription, err := p.Subscription(ctx, checkout.SubscriptionID)
	if err != nil {
		t.Fatal("the synthetic subscription disappeared after a refund")
	}
	actual := result{Brand: detached.Brand, Last4: detached.Last4, Month: detached.ExpMonth, Year: detached.ExpYear,
		Setup: state.Setups[0].Status, Checkout: checkout.Status, Subscription: string(subscription.Status),
		Partial: *partial.Amount, Full: *full.Amount, Currency: full.Currency, Canceled: []bool{partial.CanceledSubscription, full.CanceledSubscription}}
	for _, op := range p.Snapshot().Operations {
		switch op.Method {
		case "createCheckout", "confirmSetup", "refund":
			continue // The Go API also records its generic payment calls and development helpers.
		}
		if !op.At.Equal(*clock) || op.Reference == "go-fake-store-receipt" {
			t.Fatal("an operation used the wrong clock or recorded a native store receipt")
		}
		actual.Operations = append(actual.Operations, [2]string{op.Method, op.Outcome})
	}
	if !reflect.DeepEqual(actual, published) {
		t.Fatal("Go and the published provider recorded different card or refund transitions")
	}
}

func TestCaptureOptionalCatalogDefaultsMatchPublishedProvider(t *testing.T) {
	const price = "price_go-basic"
	const user = "go-catalog-user"
	clock := time.Date(2026, time.January, 31, 14, 17, 3, 250_000_000, time.UTC)
	provider, err := New(Config{StrictCatalog: true, Catalog: map[string]Price{price: {}}, Now: func() time.Time { return clock }})
	if err != nil {
		t.Fatal("the simulator refused a registered price without optional catalog properties")
	}
	if absent, err := provider.UpdateUserSubscription(t.Context(), UserSubscriptionUpdate{UserID: user, NewProductID: "price_go-absent"}); err != nil || absent.Updated || absent.CheckoutURL != "" {
		t.Fatal("the strict simulator accepted an unlisted price")
	}
	if next, err := provider.UpdateUserSubscription(t.Context(), UserSubscriptionUpdate{UserID: user, NewProductID: price}); err != nil || next.Updated || next.CheckoutURL == "" {
		t.Fatal("the simulator did not create a checkout for the registered price")
	}
	records := provider.Snapshot()
	if len(records.Checkouts) != 1 || len(records.Subscriptions) != 1 {
		t.Fatal("the simulator did not create exactly one subscription and checkout")
	}
	verified, err := provider.VerifyPayment(t.Context(), payments.Proof{Reference: records.Checkouts[0].ID})
	if err != nil || verified.ProductID != price {
		t.Fatal("the registered price did not serve as its default product ID")
	}
	retain := false
	refund, err := provider.Refund(RefundInput{SubscriptionID: records.Subscriptions[0].ID, CancelSubscription: &retain})
	if err != nil || refund.Amount != nil || refund.Currency != "usd" {
		t.Fatal("the simulator invented an unconfigured refund amount or lost the default currency")
	}
	type defaults struct {
		ProductID, Currency string
		End                 int64
		Amount              *int64
	}
	actual := defaults{verified.ProductID, refund.Currency, records.Subscriptions[0].PeriodEnd.Unix(), refund.Amount}
	if actual.End != time.Date(2026, time.March, 3, 14, 17, 3, 0, time.UTC).Unix() {
		t.Fatal("the default monthly period did not use the calendar rollover")
	}
	t.Run("published", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_PAYMENT_CAPTURE_NODE_DIR")
		if directory == "" {
			t.Skip("requires the pinned published TypeScript payments capture provider")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", `
import assert from 'node:assert/strict';
import {createPaymentsCaptureProvider,PaymentsCaptureLedger} from '@molecule/api-payments-capture';
const price=process.argv[1], userId=process.argv[2];
const p=createPaymentsCaptureProvider({ledger:new PaymentsCaptureLedger(),strictCatalog:true,catalog:{[price]:{}},
  now:()=>Date.UTC(2026,0,31,14,17,3,250)});
const absent=await p.updateSubscription({userId,newProductId:'price_go-absent'});
assert.equal(absent.checkoutUrl,undefined);
await p.updateSubscription({userId,newProductId:price});
const rows=p.getCaptured(), checkout=rows.checkoutSessions[0], sub=rows.subscriptions[0];
const verified=await p.verifySubscription(checkout.id);
const refund=p.refund({subscriptionId:sub.id,cancelSubscription:false});
process.stdout.write(JSON.stringify({ProductID:verified.productId,Currency:refund.currency,End:sub.currentPeriodEnd,Amount:refund.amount}));
`, price, user)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "APP_ORIGIN=https://example.test"}
		output, err := command.Output()
		var reference defaults
		if err != nil || json.Unmarshal(output, &reference) != nil || !reflect.DeepEqual(actual, reference) {
			t.Fatal("the Go and published providers resolved different optional catalog defaults")
		}
	})
}
