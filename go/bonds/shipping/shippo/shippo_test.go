package shippo_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/shipping/easypost"
	"github.com/molecule-dev/molecule/go/bonds/shipping/shippo"
	"github.com/molecule-dev/molecule/go/core/shipping"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestShippingConfigurationsRedactCredentials(t *testing.T) {
	const key = "go-private-shipping-config-fixture"
	const endpoint = "https://go.invalid/api?credential=" + key
	for _, config := range []any{shippo.Config{APIKey: key, BaseURL: endpoint}, easypost.Config{APIKey: key, BaseURL: endpoint}} {
		encoded, err := json.Marshal(config)
		if err != nil || strings.Contains(string(encoded), key) || strings.Contains(fmt.Sprintf("%v %+v %#v", config, config, config), key) {
			t.Errorf("shipping configuration %T exposed credential-shaped fields", config)
		}
	}
}

func TestShippoProtocol(t *testing.T) {
	const shipment = `{"object_id":"go-shipment","rates":[{"object_id":"go-rate","provider":"USPS","amount":"8.40","currency":"USD","estimated_days":2,"servicelevel":{"name":"Priority","token":"go-priority"}}]}`
	var purchases, refunds atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "ShippoToken go-fixture" {
			t.Error("Shippo fixture authentication was missing")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /carrier_accounts/":
			if r.URL.Query().Get("results") != "1" {
				t.Error("credential probe was not bounded")
			}
			_, _ = w.Write([]byte(`{"results":[]}`))
		case "POST /shipments/":
			var input struct {
				From    struct{ ZIP, Country string } `json:"address_from"`
				To      struct{ ZIP, Country string } `json:"address_to"`
				Parcels []struct {
					Weight string
					Length string
					Mass   string `json:"mass_unit"`
					Unit   string `json:"distance_unit"`
				}
				Async bool
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.From.ZIP != "10001" || input.To.Country != "US" ||
				len(input.Parcels) != 1 || input.Parcels[0].Weight != "1.25" || input.Parcels[0].Length != "10" || input.Async ||
				input.Parcels[0].Mass != "lb" || input.Parcels[0].Unit != "in" {
				t.Error("shipment mapping or inches/pounds default changed")
			}
			_, _ = w.Write([]byte(shipment))
		case "GET /shipments/go-shipment":
			_, _ = w.Write([]byte(shipment))
		case "POST /transactions/":
			purchases.Add(1)
			var input struct {
				Rate  string
				File  string `json:"label_file_type"`
				Async bool
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Rate != "go-rate" || input.File != "PDF" || input.Async {
				t.Error("label request did not reference the chosen shipment's rate")
			}
			_, _ = w.Write([]byte(`{"object_id":"go-label","status":"SUCCESS","tracking_number":"go-package","label_url":"https://go.invalid/go-label.pdf"}`))
		case "POST /refunds/":
			refunds.Add(1)
			var input struct {
				Transaction string
				Async       bool
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Transaction != "go-label" || input.Async {
				t.Error("refund request was not bound to the label")
			}
			_, _ = w.Write([]byte(`{"status":"QUEUED"}`))
		case "GET /tracks/usps/go-package":
			_, _ = w.Write([]byte(`{"carrier":"USPS","tracking_number":"go-package","eta":"2026-12-07","tracking_status":{"status":"DELIVERED"},"tracking_history":[{"status":"DELIVERED","status_date":"2026-12-07T18:00:00Z","location":{"city":"Go City","state":"NY","country":"US"}},{"status":"TRANSIT","status_date":"2026-12-06T14:00:00Z"}]}`))
		default:
			t.Error("unexpected Shippo route")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	config := shippo.Config{APIKey: "go-fixture", BaseURL: server.URL}
	provider, err := shippo.New(config)
	if err != nil || provider.Probe(t.Context()) != nil {
		t.Fatal("Shippo credential probe failed")
	}
	registry := new(bond.Registry)
	if _, err := shipping.GetRates(t.Context(), registry, shipping.Shipment{}); !errors.Is(err, shipping.ErrUnbonded) {
		t.Fatal("shipping rate request accepted a missing configuration")
	}
	if err := shipping.SetProvider(registry, provider); err != nil || !shipping.HasProvider(registry) || shipping.HasProvider(new(bond.Registry)) {
		t.Fatal("shipping provider did not register in just one application")
	}
	carriers, err := shipping.ListSupportedCarriers(t.Context(), registry)
	if err != nil || !slices.Contains(carriers, "usps") {
		t.Fatal("Shippo carrier discovery failed")
	}
	if _, err := shipping.CreateShipment(t.Context(), registry, shipping.Shipment{}); !errors.Is(err, shippo.ErrInput) {
		t.Fatal("invalid shipment could reach the provider")
	}
	input := shipping.Shipment{From: shipping.Address{Street1: "1 Go Street", City: "Go City", PostalCode: "10001", Country: "us"},
		To:      shipping.Address{Street1: "2 Go Road", City: "Go Town", PostalCode: "10004", Country: "US"},
		Parcels: []shipping.Parcel{{Length: 10, Width: 8, Height: 6, Weight: 1.25}}}
	quote, err := shipping.CreateShipment(t.Context(), registry, input)
	if err != nil || quote.ShipmentID != "go-shipment" || len(quote.Rates) != 1 || quote.Rates[0].Carrier != "usps" || quote.Rates[0].Amount.Amount != "8.40" ||
		quote.Rates[0].DeliveryEstimate == nil || *quote.Rates[0].DeliveryEstimate.BusinessDays != 2 {
		t.Fatal("shipment quote lost stable ID, decimal precision, or delivery information")
	}
	if rates, err := shipping.GetRates(t.Context(), registry, input); err != nil || len(rates) != 1 || rates[0].RateID != quote.Rates[0].RateID {
		t.Fatal("quote-only entry point did not reuse the shipment mapping")
	}
	if _, err := shipping.CreateLabel(t.Context(), registry, quote.ShipmentID, quote.Rates[0]); !errors.Is(err, shippo.ErrLabelWrites) {
		t.Fatal("label purchase was enabled by default")
	}
	if err := shipping.VoidLabel(t.Context(), registry, "go-label"); !errors.Is(err, shippo.ErrLabelWrites) {
		t.Fatal("refund was enabled by default")
	}
	config.AllowLabelWrites = true
	provider, err = shippo.New(config)
	if err != nil || shipping.SetProvider(registry, provider) != nil {
		t.Fatal("could not initialize authorized label fixture")
	}
	stale := quote.Rates[0]
	stale.Amount.Amount = "0.01"
	if _, err := shipping.CreateLabel(t.Context(), registry, quote.ShipmentID, stale); !errors.Is(err, shippo.ErrRate) || purchases.Load() != 0 {
		t.Fatal("a changed client price permitted a purchase")
	}
	label, err := shipping.CreateLabel(t.Context(), registry, quote.ShipmentID, quote.Rates[0])
	if err != nil || purchases.Load() != 1 || label.ID != "go-label" || label.TrackingNumber != "go-package" || label.Amount == nil || *label.Amount != quote.Rates[0].Amount {
		t.Fatal("the bound purchase lost its quoted price or tracking identifier")
	}
	if err := shipping.VoidLabel(t.Context(), registry, label.ID); err != nil || refunds.Load() != 1 {
		t.Fatal("refund was not requested for the acquired label")
	}
	tracking, err := shipping.TrackPackage(t.Context(), registry, "USPS", label.TrackingNumber)
	if err != nil || tracking.Status != shipping.Delivered || len(tracking.Events) != 2 || tracking.Events[1].Status != shipping.InTransit ||
		tracking.Events[0].Location != "Go City, NY, US" || tracking.EstimatedDelivery == nil || tracking.EstimatedDelivery.Latest == nil {
		t.Fatal("tracking history or delivery estimate did not normalize correctly")
	}
}

func TestShippoCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SHIPPING_VENDOR") != "1" || os.Getenv("SHIPPO_API_KEY") == "" {
		t.Skip("Shippo credential verification is opt-in")
	}
	provider, err := shippo.New(shippo.Config{})
	if err != nil {
		t.Fatal("could not initialize configured shipping provider")
	}
	if err := provider.Probe(t.Context()); err != nil {
		t.Fatalf("Shippo read-only credential verification failed: %v", err)
	}
}

func TestShippoSyntheticTrackingLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SHIPPING_VENDOR") != "1" || !strings.HasPrefix(os.Getenv("SHIPPO_API_KEY"), "shippo_test_") {
		t.Skip("explicit Shippo test-mode credential required")
	}
	provider, err := shippo.New(shippo.Config{})
	if err != nil {
		t.Fatal("could not initialize Shippo test-mode provider")
	}
	result, err := provider.TrackPackage(t.Context(), "shippo", "SHIPPO_DELIVERED")
	if err != nil || result.Status != shipping.Delivered || len(result.Events) == 0 {
		t.Fatalf("Shippo synthetic tracking did not validate: %v", err)
	}
}

func TestShippoSandboxLabelLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SHIPPING_VENDOR") != "1" || !strings.HasPrefix(os.Getenv("SHIPPO_API_KEY"), "shippo_test_") {
		t.Skip("explicit Shippo test-mode credential required")
	}
	provider, err := shippo.New(shippo.Config{AllowLabelWrites: true})
	if err != nil {
		t.Fatal("could not initialize Shippo test-mode provider")
	}
	const fixturePhone = "+14155550100"
	quote, err := provider.CreateShipment(t.Context(), shipping.Shipment{
		From:    shipping.Address{Name: "go-sandbox-sender", Street1: "215 Clayton St", City: "San Francisco", State: "CA", PostalCode: "94117", Country: "US", Phone: fixturePhone},
		To:      shipping.Address{Name: "go-sandbox-recipient", Street1: "965 Mission St", City: "San Francisco", State: "CA", PostalCode: "94103", Country: "US", Phone: fixturePhone},
		Parcels: []shipping.Parcel{{Length: 10, Width: 8, Height: 6, Weight: 1}},
	})
	if err != nil || len(quote.Rates) == 0 {
		t.Fatalf("Shippo sandbox quote did not return rates: %v", err)
	}
	idx := slices.IndexFunc(quote.Rates, func(rate shipping.Rate) bool { return rate.Carrier == "usps" })
	if idx < 0 {
		t.Skip("test account did not return a USPS sandbox rate")
	}
	label, err := provider.CreateLabel(t.Context(), quote.ShipmentID, quote.Rates[idx])
	if err != nil || label.ID == "" || label.TrackingNumber == "" || label.Amount == nil {
		t.Fatalf("Shippo sandbox label could not be verified: %v", err)
	}
	if err := provider.VoidLabel(t.Context(), label.ID); err != nil {
		t.Fatalf("Shippo sandbox refund was rejected: %v", err)
	}
}
