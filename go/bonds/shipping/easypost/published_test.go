package easypost

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/shipping"
)

type lifecycle struct {
	Carriers []string
	Quote    shipping.Quote
	Rates    []shipping.Rate
	Label    shipping.Label
	Tracking shipping.Tracking
}

func TestEasyPostPublishedLifecycle(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_EASYPOST_NODE_DIR")
	if reference == "" {
		t.Skip("requires the published EasyPost provider")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published EasyPost provider")
	}
	var quotes, buys, refunds, trackers, preflight atomic.Int32
	const quote = `{"id":"go-shipment","rates":[{"id":"go-rate","carrier":"USPS","service":"Ground","rate":"4.99","currency":"USD","delivery_days":null,"est_delivery_days":2,"delivery_date":"2026-12-09"}]}`
	const fixture = "go-easypost-key"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key, password, auth := r.BasicAuth()
		if !auth || key != fixture || password != "" || r.Header.Get("Accept") != "application/json" {
			t.Error("EasyPost authorization did not match the published contract")
		}
		check := func(body string) {
			var actual, expected any
			if json.NewDecoder(r.Body).Decode(&actual) != nil || json.Unmarshal([]byte(body), &expected) != nil ||
				!reflect.DeepEqual(actual, expected) {
				t.Error("EasyPost request fields differed from the expected wire")
			}
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /v2/shipments":
			check(`{"shipment":{"from_address":{"name":"go-from","street1":"go-road","city":"Go City","zip":"10001","country":"US"},"to_address":{"name":"go-to","street1":"go-lane","city":"Go Town","zip":"10002","country":"US"},"parcel":{"length":10,"width":4,"height":1,"weight":35.274}}}`)
			quotes.Add(1)
			_, _ = io.WriteString(w, quote)
		case "GET /v2/shipments/go-shipment":
			preflight.Add(1)
			_, _ = io.WriteString(w, quote)
		case "POST /v2/shipments/go-shipment/buy":
			check(`{"rate":{"id":"go-rate"}}`)
			buys.Add(1)
			_, _ = io.WriteString(w, `{"id":"go-shipment","tracking_code":"go-tracking","selected_rate":{"carrier":"USPS","service":"Ground","rate":"4.99","currency":"USD"},"postage_label":{"label_url":"https://example.invalid/go-label"}}`)
		case "POST /v2/shipments/go-shipment/refund":
			if r.ContentLength != 0 {
				t.Error("EasyPost refund carried an unexpected body")
			}
			refunds.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case "POST /v2/trackers":
			check(`{"tracker":{"carrier":"usps","tracking_code":"go-tracking"}}`)
			trackers.Add(1)
			_, _ = io.WriteString(w, `{"carrier":"USPS","tracking_code":"go-tracking","status":"OUT_FOR_DELIVERY","est_delivery_date":"2026-12-09","tracking_details":[{"status":"IN_TRANSIT","datetime":"2026-12-08T12:00:00Z","message":"Go scan","tracking_location":{"city":"Go City","state":"NY","country":"US"}}]}`)
		default:
			t.Error("EasyPost sent a request to an unexpected operation")
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	p, err := New(Config{APIKey: fixture, BaseURL: server.URL + "/v2", AllowLabelWrites: true})
	if err != nil {
		t.Fatal(err)
	}
	input := shipping.Shipment{
		From:    shipping.Address{Name: "go-from", Street1: "go-road", City: "Go City", PostalCode: "10001", Country: "US"},
		To:      shipping.Address{Name: "go-to", Street1: "go-lane", City: "Go Town", PostalCode: "10002", Country: "US"},
		Parcels: []shipping.Parcel{{Length: 25.4, Width: 10.16, Height: 2.54, Weight: 1, DistanceUnit: "cm", MassUnit: "kg"}},
	}
	carriers, err := p.ListSupportedCarriers(ctx)
	if err != nil {
		t.Fatal("Go could not list the carriers")
	}
	quoted, err := p.CreateShipment(ctx, input)
	if err != nil || len(quoted.Rates) != 1 {
		t.Fatal("Go could not preserve the quote")
	}
	rates, err := p.GetRates(ctx, input)
	if err != nil {
		t.Fatal("Go did not expose the display-only rates")
	}
	label, err := p.CreateLabel(ctx, quoted.ShipmentID, quoted.Rates[0])
	if err != nil || p.VoidLabel(ctx, label.ID) != nil {
		t.Fatal("Go did not complete the authorized label and refund")
	}
	tracking, err := p.TrackPackage(ctx, "usps", label.TrackingNumber)
	if err != nil {
		t.Fatal("Go could not track the acquired label")
	}
	data, err := json.Marshal(input)
	if err != nil {
		t.Fatal("could not encode the synthetic shipment")
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedLifecycle)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "EASYPOST_API_URL=" + server.URL + "/v2", "EASYPOST_API_KEY=" + fixture,
		"GO_EASYPOST_SHIPMENT=" + string(data)}
	output, err := command.Output()
	var expected lifecycle
	if err != nil || json.Unmarshal(output, &expected) != nil {
		t.Fatal("published EasyPost lifecycle did not finish")
	}
	native := lifecycle{Carriers: carriers, Quote: quoted, Rates: rates, Label: label, Tracking: tracking}
	if !reflect.DeepEqual(native, expected) {
		t.Fatal("Go changed the published quote, carrier catalog, label, or tracking result")
	}
	if quotes.Load() != 4 || buys.Load() != 2 || refunds.Load() != 2 || trackers.Load() != 2 || preflight.Load() != 1 {
		t.Fatal("the two providers did not complete the expected operations and price check")
	}
}

const publishedLifecycle = `
import {provider} from '@molecule/api-shipping-easypost';
const shipment=JSON.parse(process.env.GO_EASYPOST_SHIPMENT);
const carriers=await provider.listSupportedCarriers();
const quote=await provider.createShipment(shipment);
const rates=await provider.getRates(shipment);
const label=await provider.createLabel(quote.shipmentId,quote.rates[0]);
await provider.voidLabel(label.id);
const tracking=await provider.trackPackage('usps',label.trackingNumber);
process.stdout.write(JSON.stringify({carriers,quote,rates,label,tracking}));
`
