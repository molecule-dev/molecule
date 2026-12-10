package capture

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

	"github.com/molecule-dev/molecule/go/core/payments"
)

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
process.stdout.write(JSON.stringify({signature,states:[parseCaptureWebhookEvent(event),parseCaptureWebhookEvent(deleted),parseCaptureWebhookEvent(invoice)],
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
	if json.Unmarshal(output, &want) != nil || want.Signature == "" || len(want.States) != 3 || len(want.Valid) != 5 {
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
	for _, event := range []string{envelope.Type, "customer.subscription.deleted", "invoice.payment_succeeded"} {
		result, err := ParseWebhookEvent(payments.Webhook{Type: event, Data: envelope.Data.Object})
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
