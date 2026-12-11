package shippo_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/shipping/shippo"
	"github.com/molecule-dev/molecule/go/core/shipping"
)

type shippoLifecycle struct {
	Carriers []string
	Quote    shipping.Quote
	Rates    []shipping.Rate
	Label    shipping.Label
	Tracking shipping.Tracking
}

func TestShippoPublishedLifecycle(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_SHIPPO_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published Shippo provider")
	}
	const fixture = "go-shippo-key"
	const quote = `{"object_id":"go-shipment","rates":[{"object_id":"go-rate","provider":"USPS","amount":"8.40","currency":"USD","estimated_days":2,"servicelevel":{"name":null,"token":"go-priority"}},{"object_id":"go-rate-alt","provider":"UPS","amount":"7.99","currency":"USD","estimated_days":null,"servicelevel":{"name":"","token":"go-hidden"}}]}`
	var estimates, buys, refunds, tracks, preflight atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "ShippoToken "+fixture || r.Header.Get("Accept") != "application/json" {
			t.Error("Shippo request did not use the published authentication and response format")
		}
		check := func(body string) {
			var actual, expected any
			if r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(r.Body).Decode(&actual) != nil ||
				json.Unmarshal([]byte(body), &expected) != nil || !reflect.DeepEqual(actual, expected) {
				t.Error("Shippo request differed from the published wire format")
			}
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /shipments/":
			check(`{"address_from":{"name":"go-from","street1":"go-road","city":"Go City","zip":"10001","country":"US"},"address_to":{"name":"go-to","street1":"go-lane","city":"Go Town","zip":"10002","country":"US"},"parcels":[{"length":"10","width":"4","height":"1","weight":"1.5","distance_unit":"in","mass_unit":"lb"},{"length":"15","width":"8","height":"2","weight":"300","distance_unit":"cm","mass_unit":"g"}],"async":false}`)
			estimates.Add(1)
			_, _ = io.WriteString(w, quote)
		case "GET /shipments/go-shipment":
			preflight.Add(1)
			_, _ = io.WriteString(w, quote)
		case "POST /transactions/":
			check(`{"rate":"go-rate","label_file_type":"PDF","async":false}`)
			buys.Add(1)
			_, _ = io.WriteString(w, `{"object_id":"go-label","status":"SUCCESS","tracking_number":"go-tracking","label_url":"https://example.invalid/go-label"}`)
		case "POST /refunds/":
			check(`{"transaction":"go-label","async":false}`)
			refunds.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case "GET /tracks/usps/go-tracking":
			tracks.Add(1)
			_, _ = io.WriteString(w, `{"carrier":"USPS","tracking_number":"go-tracking","eta":"2026-12-09","tracking_status":{"status":"OUT_FOR_DELIVERY"},"tracking_history":[{"status":"OUT_FOR_DELIVERY","status_date":"2026-12-08T12:00:00Z","status_details":"Go scan","location":{"city":"Go City","state":"NY","country":"US","zip":"10001"}},{"status":"TRANSIT","status_date":"2026-12-07T12:00:00Z"}]}`)
		default:
			t.Error("Shippo sent an unexpected operation")
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	provider, err := shippo.New(shippo.Config{APIKey: fixture, BaseURL: server.URL, AllowLabelWrites: true})
	if err != nil {
		t.Fatal(err)
	}
	input := shipping.Shipment{
		From: shipping.Address{Name: "go-from", Street1: "go-road", City: "Go City", PostalCode: "10001", Country: "US"},
		To:   shipping.Address{Name: "go-to", Street1: "go-lane", City: "Go Town", PostalCode: "10002", Country: "US"},
		Parcels: []shipping.Parcel{
			{Length: 10, Width: 4, Height: 1, Weight: 1.5},
			{Length: 15, Width: 8, Height: 2, Weight: 300, DistanceUnit: "cm", MassUnit: "g"},
		},
	}
	carriers, err := provider.ListSupportedCarriers(ctx)
	if err != nil {
		t.Fatal("Go did not list carriers")
	}
	quoted, err := provider.CreateShipment(ctx, input)
	if err != nil || len(quoted.Rates) != 2 {
		t.Fatal("Go did not return both shipment rates")
	}
	rates, err := provider.GetRates(ctx, input)
	if err != nil {
		t.Fatal("Go did not return the display-only rates")
	}
	label, err := provider.CreateLabel(ctx, quoted.ShipmentID, quoted.Rates[0])
	if err != nil || provider.VoidLabel(ctx, label.ID) != nil {
		t.Fatal("Go did not complete the authorized label and refund")
	}
	tracking, err := provider.TrackPackage(ctx, "USPS", label.TrackingNumber)
	if err != nil {
		t.Fatal("Go did not track the purchased label")
	}
	data, err := json.Marshal(input)
	if err != nil {
		t.Fatal("could not encode the synthetic shipment")
	}
	const script = `
import {provider} from '@molecule/api-shipping-shippo';
const shipment = JSON.parse(process.env.GO_SHIPPO_SHIPMENT);
const carriers = await provider.listSupportedCarriers();
const quote = await provider.createShipment(shipment);
const rates = await provider.getRates(shipment);
const label = await provider.createLabel(quote.shipmentId, quote.rates[0]);
await provider.voidLabel(label.id);
const tracking = await provider.trackPackage('USPS', label.trackingNumber);
process.stdout.write(JSON.stringify({carriers, quote, rates, label, tracking}));
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "SHIPPO_API_URL=" + server.URL, "SHIPPO_API_KEY=" + fixture,
		"GO_SHIPPO_SHIPMENT=" + string(data)}
	output, err := command.Output()
	var expected shippoLifecycle
	if err != nil || json.Unmarshal(output, &expected) != nil {
		t.Fatal("published Shippo lifecycle did not finish")
	}
	if native := (shippoLifecycle{carriers, quoted, rates, label, tracking}); !reflect.DeepEqual(native, expected) {
		t.Fatal("Go changed the published carrier catalog, quote, rates, label, or tracking result")
	}
	if estimates.Load() != 4 || buys.Load() != 2 || refunds.Load() != 2 || tracks.Load() != 2 || preflight.Load() != 1 {
		t.Fatal("the providers did not complete the expected operations and Go price check")
	}
}
