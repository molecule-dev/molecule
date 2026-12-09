package capture

import (
	"encoding/json"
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
