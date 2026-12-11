package easypost

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/shipping"
)

func TestEasyPostQuotesAndTrackingProtocol(t *testing.T) {
	var requests atomic.Int64
	const key = "go-easypost-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		account, password, ok := r.BasicAuth()
		if !ok || account != key || password != "" || r.Header.Get("Accept") != "application/json" || r.Method != http.MethodPost {
			t.Error("EasyPost request did not match its Basic-auth JSON contract")
		}
		switch r.URL.Path {
		case "/v2/shipments":
			var data struct {
				Shipment struct {
					From   address `json:"from_address"`
					To     address `json:"to_address"`
					Parcel parcel  `json:"parcel"`
				} `json:"shipment"`
			}
			if json.NewDecoder(r.Body).Decode(&data) != nil || data.Shipment.From.ZIP != "10001" ||
				data.Shipment.To.City != "Go Example" || data.Shipment.Parcel != (parcel{Length: 10, Width: 4, Height: 1, Weight: 35.274}) {
				t.Error("EasyPost parcel units or address fields changed on the wire")
			}
			_, _ = w.Write([]byte(`{"id":"go-shipment","rates":[{"id":"go-rate","carrier":"USPS","service":"Ground","rate":"4.99","currency":"USD","delivery_days":null,"est_delivery_days":2,"delivery_date":"2026-12-09"}]}`))
		case "/v2/trackers":
			var body map[string]map[string]string
			if json.NewDecoder(r.Body).Decode(&body) != nil || body["tracker"]["tracking_code"] != "go-tracking" || body["tracker"]["carrier"] != "usps" {
				t.Error("tracking request lost carrier or tracking code")
			}
			_, _ = w.Write([]byte(`{"carrier":"USPS","tracking_code":"go-tracking","status":"OUT_FOR_DELIVERY","est_delivery_date":"2026-12-08","tracking_details":[{"status":"PRE_TRANSIT","message":"go-ready"},{"datetime":"2026-12-07T21:14:00Z","status":"cancelled","tracking_location":{"city":"Go Example","state":"NY","country":"US"}}]}`))
		default:
			t.Errorf("unexpected EasyPost test endpoint: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	t.Setenv(APIKeyName, "")
	t.Setenv(APIURLName, "")
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	carriers, err := provider.ListSupportedCarriers(t.Context())
	if err != nil || len(carriers) != 12 || carriers[0] != "usps" {
		t.Fatal("provider's static carrier list changed")
	}
	carriers[0] = "go-mutation"
	if again, _ := provider.ListSupportedCarriers(t.Context()); again[0] != "usps" {
		t.Fatal("caller could change the carrier registry")
	}
	input := shipping.Shipment{
		From: shipping.Address{PostalCode: "10001", Street1: "Go Street"},
		To:   shipping.Address{City: "Go Example"},
		Parcels: []shipping.Parcel{{
			Length: 25.4, Width: 10.16, Height: 2.54, Weight: 1, DistanceUnit: "cm", MassUnit: "kg",
		}},
	}
	if _, err := provider.CreateShipment(t.Context(), input); err == nil || !strings.Contains(err.Error(), APIKeyName) {
		t.Fatal("missing credential did not return a configuration error")
	}
	t.Setenv(APIKeyName, key)
	t.Setenv(APIURLName, server.URL+"/v2/")
	quote, err := provider.CreateShipment(t.Context(), input)
	if err != nil || quote.ShipmentID != "go-shipment" || len(quote.Rates) != 1 ||
		quote.Rates[0].Carrier != "usps" || quote.Rates[0].Amount.Amount != "4.99" || quote.Rates[0].RateID != "go-rate" ||
		quote.Rates[0].DeliveryEstimate == nil || *quote.Rates[0].DeliveryEstimate.BusinessDays != 2 ||
		quote.Rates[0].DeliveryEstimate.Latest.Format(time.DateOnly) != "2026-12-09" {
		t.Fatalf("EasyPost quote lost its price, date or rate identifier: %v", err)
	}
	if rates, err := provider.GetRates(t.Context(), input); err != nil || len(rates) != 1 {
		t.Fatal("display-only quotes did not share the shipment conversion")
	}
	tracking, err := provider.TrackPackage(t.Context(), "usps", "go-tracking")
	if err != nil || tracking.Status != shipping.OutForDelivery || tracking.Carrier != "usps" || tracking.TrackingNumber != "go-tracking" ||
		len(tracking.Events) != 2 || !tracking.Events[0].Timestamp.Equal(time.Unix(0, 0)) ||
		tracking.Events[1].Status != shipping.Failure || tracking.Events[1].Location != "Go Example, NY, US" ||
		tracking.EstimatedDelivery == nil || tracking.EstimatedDelivery.Latest.Format(time.DateOnly) != "2026-12-08" {
		t.Fatalf("EasyPost tracking status, history or estimate changed: %v", err)
	}
	input.Parcels = append(input.Parcels, input.Parcels[0])
	if _, err := provider.CreateShipment(t.Context(), input); !errors.Is(err, ErrInput) || requests.Load() != 3 {
		t.Fatal("multi-parcel request was flattened or unexpectedly delivered")
	}
}

func TestEasyPostLabelWritesRequireConfigAndExactRate(t *testing.T) {
	var gets, buys, refunds atomic.Int64
	const quote = `{"id":"go-shipment","rates":[{"id":"go-rate","carrier":"FedEx","service":"HomeDelivery","rate":"10.00","currency":"USD"}]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/shipments/go-shipment":
			gets.Add(1)
			_, _ = w.Write([]byte(quote))
		case r.Method == http.MethodPost && r.URL.Path == "/shipments/go-shipment/buy":
			buys.Add(1)
			var payload map[string]map[string]string
			if json.NewDecoder(r.Body).Decode(&payload) != nil || payload["rate"]["id"] != "go-rate" {
				t.Error("native label purchase selected a different rate")
			}
			_, _ = w.Write([]byte(`{"id":"go-shipment","tracking_code":"go-tracking","postage_label":{"label_url":"https://example.invalid/go-label"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/shipments/go-shipment/refund":
			refunds.Add(1)
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected label request: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	config := Config{APIKey: "go-easypost-fixture", BaseURL: server.URL}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	selected := shipping.Rate{RateID: "go-rate", Amount: shipping.Amount{Amount: "10.00", Currency: "USD"}}
	if _, err := provider.CreateLabel(t.Context(), "go-shipment", selected); !errors.Is(err, ErrLabelWrites) {
		t.Fatal("default provider could buy a label")
	}
	if err := provider.VoidLabel(t.Context(), "go-shipment"); !errors.Is(err, ErrLabelWrites) || refunds.Load() != 0 {
		t.Fatal("default provider could initiate a refund")
	}
	config.AllowLabelWrites = true
	provider, err = New(config)
	if err != nil {
		t.Fatal(err)
	}
	modified := selected
	modified.Amount.Amount = "1.00"
	if _, err := provider.CreateLabel(t.Context(), "go-shipment", modified); !errors.Is(err, ErrRate) || buys.Load() != 0 {
		t.Fatal("price-mismatched rate led to a label purchase")
	}
	label, err := provider.CreateLabel(t.Context(), "go-shipment", selected)
	if err != nil || label.ID != "go-shipment" || label.TrackingNumber != "go-tracking" || label.Carrier != "fedex" ||
		label.Service != "HomeDelivery" || label.Amount == nil || *label.Amount != selected.Amount || label.LabelURL == "" ||
		gets.Load() != 2 || buys.Load() != 1 {
		t.Fatalf("EasyPost label did not match the checked rate: %v", err)
	}
	if err := provider.VoidLabel(t.Context(), label.ID); err != nil || refunds.Load() != 1 {
		t.Fatalf("explicit refund did not use the shipment identifier: %v", err)
	}
}

func TestEasyPostDimensionsAndInvalidMeasurements(t *testing.T) {
	for _, test := range []struct {
		weight float64
		unit   string
		ounces float64
	}{{1, "", 16}, {1, "lb", 16}, {3, "oz", 3}, {28.3495, "g", 1}, {1, "kg", 35.274}} {
		out, err := providerParcel(shipping.Parcel{Length: 10, Width: 4, Height: 1, Weight: test.weight, MassUnit: test.unit})
		if err != nil || out.Weight != test.ounces || out.Length != 10 {
			t.Fatalf("mass conversion was incorrect for %q: %v", test.unit, err)
		}
	}
	for _, input := range []shipping.Parcel{
		{Length: 1, Width: 1, Height: 1, Weight: math.NaN()},
		{Length: 1, Width: 1, Height: 1, Weight: 1, MassUnit: "mg"},
		{Length: 1, Width: 1, Height: 1, Weight: 1, DistanceUnit: "metre"},
		{Length: math.Inf(1), Width: 1, Height: 1, Weight: 1},
	} {
		if _, err := providerParcel(input); !errors.Is(err, ErrInput) {
			t.Fatal("unsupported or nonfinite dimensions were accepted")
		}
	}
}
