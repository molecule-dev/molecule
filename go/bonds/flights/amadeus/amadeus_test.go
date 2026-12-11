package amadeus_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/flights/amadeus"
	"github.com/molecule-dev/molecule/go/core/flights"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestAmadeusFlightSearchRepriceAndOAuth(t *testing.T) {
	var tokenCalls, searches, pricingCalls atomic.Int32
	var limit atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/security/oauth2/token":
			if r.Method != http.MethodPost || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") ||
				r.ParseForm() != nil || r.Form.Get("client_id") != "go-id" || r.Form.Get("client_secret") != "go-fixture-secret" || r.Form.Get("grant_type") != "client_credentials" {
				t.Error("incorrect Amadeus OAuth form or endpoint")
			}
			n := tokenCalls.Add(1)
			_, _ = fmt.Fprintf(w, `{"access_token":"go-token-%d","expires_in":300,"token_type":"Bearer"}`, n)
		case "/v2/shopping/flight-offers":
			if r.Header.Get("Authorization") == "Bearer go-token-1" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer go-token-2" {
				t.Error("flight search did not retry with renewed authorization")
			}
			if limit.Load() {
				w.Header().Set("Retry-After", "19")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":"go-private-untrusted-response"}`))
				return
			}
			query := r.URL.Query()
			if query.Get("originLocationCode") != "TLL" || query.Get("destinationLocationCode") != "LHR" || query.Get("departureDate") != "2027-02-18" ||
				query.Get("returnDate") != "2027-02-22" || query.Get("adults") != "2" || query.Get("children") != "1" || query.Get("travelClass") != "PREMIUM_ECONOMY" || query.Get("max") != "2" {
				t.Error("flight query did not carry dates, cabin, passengers, and offer bound")
			}
			n := searches.Add(1)
			_, _ = fmt.Fprintf(w, `{"data":[%s]}`, offerJSON(n, "200.5"))
		case "/v1/shopping/flight-offers/pricing":
			if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/vnd.amadeus+json" || r.Header.Get("Authorization") != "Bearer go-token-2" {
				t.Error("missing Amadeus pricing wire headers")
			}
			var body struct {
				Data struct {
					Type         string
					FlightOffers []struct {
						ID      string
						Variant int `json:"goVariant"`
					}
				}
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Data.Type != "flight-offers-pricing" || len(body.Data.FlightOffers) != 1 || body.Data.FlightOffers[0].ID != "1" {
				t.Error("pricing call did not forward the original offer")
				return
			}
			pricingCalls.Add(1)
			n := body.Data.FlightOffers[0].Variant
			_, _ = fmt.Fprintf(w, `{"data":{"flightOffers":[%s]}}`, offerJSON(int32(n), fmt.Sprintf("%d.75", 290+n)))
		default:
			t.Error("unexpected Amadeus endpoint")
		}
	}))
	defer server.Close()
	ctx := t.Context()
	p, err := amadeus.New(amadeus.Config{BaseURL: server.URL, ClientID: "go-id", ClientSecret: "go-fixture-secret", OfferCacheSize: 2})
	if err != nil {
		t.Fatal(err)
	}
	var registry bond.Registry
	if _, err := flights.GetProvider(&registry); !errors.Is(err, flights.ErrUnbonded) {
		t.Fatalf("unbonded flights = %v", err)
	}
	if err := flights.SetProvider(&registry, p); err != nil || !flights.HasProvider(&registry) {
		t.Fatalf("bind flights provider: %v", err)
	}
	criteria := flights.SearchOptions{Origin: "tll", Destination: "LHR", DepartureDate: "2027-02-18", ReturnDate: "2027-02-22",
		Adults: 2, Children: 1, Cabin: flights.PremiumEconomy, MaxResults: 500}
	first, err := flights.SearchFlights(ctx, &registry, criteria)
	if err != nil || len(first) != 1 || first[0].Price != 200.5 || first[0].Currency != "EUR" || first[0].Duration != "PT5H15M" ||
		len(first[0].Segments) != 2 || first[0].Segments[0].FlightNumber != "003" || first[0].Segments[1].Aircraft != nil {
		t.Fatalf("normalized flight search = %+v, %v", first, err)
	}
	second, err := flights.SearchFlights(ctx, &registry, criteria)
	if err != nil || len(second) != 1 || first[0].ID == second[0].ID {
		t.Fatalf("offers sharing an upstream id were not isolated: %v", err)
	}
	details, err := flights.GetOffer(ctx, &registry, first[0].ID)
	if err != nil || details.ID != first[0].ID || details.Price != 291.75 || len(details.TravelerPricings) != 2 ||
		details.TravelerPricings[0].Cabin == nil || *details.TravelerPricings[0].Cabin != flights.PremiumEconomy ||
		details.TravelerPricings[1].Cabin != nil || details.TravelerPricings[1].TravelerType != flights.Child {
		t.Fatalf("repriced flight detail = %+v, %v", details, err)
	}
	pricing, err := flights.PriceOffer(ctx, &registry, second[0].ID)
	if err != nil || pricing.Price != 292.75 || pricing.OfferID != second[0].ID || time.Since(pricing.PricedAt) > time.Minute {
		t.Fatalf("repriced flight total = %+v, %v", pricing, err)
	}
	var failure *amadeus.ServiceError
	if _, err := p.GetOffer(ctx, "1"); !errors.As(err, &failure) || failure.Code != amadeus.UnknownOffer || pricingCalls.Load() != 2 {
		t.Fatalf("raw upstream id reached pricing: %v", err)
	}
	if _, err := p.SearchFlights(ctx, criteria); err != nil {
		t.Fatal(err)
	}
	if _, err := p.GetOffer(ctx, first[0].ID); !errors.As(err, &failure) || failure.Code != amadeus.UnknownOffer {
		t.Fatalf("least-recently-used offer was still retained: %v", err)
	}
	limit.Store(true)
	if _, err := p.SearchFlights(ctx, criteria); !errors.As(err, &failure) || failure.Code != "RATE_LIMITED" || failure.RetryAfter != 19*time.Second ||
		strings.Contains(err.Error(), "go-private-untrusted-response") {
		t.Fatalf("Amadeus rate limiter response = %v", err)
	}
	if tokenCalls.Load() != 2 {
		t.Fatalf("OAuth token refresh count = %d", tokenCalls.Load())
	}
}

func TestAmadeusOAuthCoalescesConcurrentSearch(t *testing.T) {
	var tokens atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/security/oauth2/token" {
			tokens.Add(1)
			time.Sleep(35 * time.Millisecond)
			_, _ = w.Write([]byte(`{"access_token":"go-shared-token","expires_in":300}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer go-shared-token" {
			t.Error("search received wrong token")
		}
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer server.Close()
	p, err := amadeus.New(amadeus.Config{BaseURL: server.URL, ClientID: "go-id", ClientSecret: "go-fixture-secret"})
	if err != nil {
		t.Fatal(err)
	}
	var callers sync.WaitGroup
	for range 8 {
		callers.Go(func() {
			if list, err := p.SearchFlights(t.Context(), flights.SearchOptions{Origin: "TLL", Destination: "LHR", DepartureDate: "2027-02-18"}); err != nil || list == nil || len(list) != 0 {
				t.Errorf("concurrent empty-flight search = %+v, %v", list, err)
			}
		})
	}
	callers.Wait()
	if tokens.Load() != 1 {
		t.Fatalf("concurrent searches minted %d tokens", tokens.Load())
	}
}

func offerJSON(variant int32, total string) string {
	return fmt.Sprintf(`{
"id":"1", "type":"flight-offer", "goVariant":%d,
"price":{"total":"189", "grandTotal":%q, "currency":"EUR"},
"itineraries":[
  {"duration":"PT2H45M", "segments":[{"departure":{"iataCode":"TLL","at":"2027-02-18T10:00:00","terminal":"1"},"arrival":{"iataCode":"LHR","at":"2027-02-18T10:45:00"},"carrierCode":"GO","number":"003","aircraft":{"code":"320"},"duration":"PT2H45M"}]},
  {"duration":"PT2H30M", "segments":[{"departure":{"iataCode":"LHR","at":"2027-02-22T10:00:00"},"arrival":{"iataCode":"TLL","at":"2027-02-22T14:30:00"},"carrierCode":"GO","number":"004"}]}
],
"travelerPricings":[
  {"travelerId":"1","travelerType":"ADULT","price":{"total":"99.99"},"fareDetailsBySegment":[{"cabin":"PREMIUM_ECONOMY"},{"cabin":"PREMIUM_ECONOMY"}]},
  {"travelerId":"2","travelerType":"CHILD","fareDetailsBySegment":[{"cabin":"PREMIUM_ECONOMY"},{"cabin":"ECONOMY"}]}
]}`, variant, total)
}
