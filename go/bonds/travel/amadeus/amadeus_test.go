package amadeus_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/travel/amadeus"
	"github.com/molecule-dev/molecule/go/core/travel"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func amadeusTravelFixture(t *testing.T, offerHotel string) (*httptest.Server, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	var tokens, calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/security/oauth2/token" {
			tokens.Add(1)
			if r.Method != http.MethodPost || r.ParseForm() != nil || r.Form.Get("client_id") != "go-trip-client" ||
				r.Form.Get("client_secret") != "go-fixture-secret" || r.Form.Get("grant_type") != "client_credentials" {
				t.Error("trip provider changed the OAuth form")
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"access_token":"go-trip-token","token_type":"Bearer","expires_in":300}`))
			return
		}
		if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer go-trip-token" {
			t.Error("trip search used an unexpected method or session")
		}
		query := r.URL.Query()
		var payload string
		switch r.URL.Path {
		case "/v2/shopping/flight-offers":
			if query.Get("originLocationCode") != "LHR" || query.Get("destinationLocationCode") != "TLL" || query.Get("adults") != "2" || query.Get("max") != "1" ||
				query.Get("returnDate") != "2027-04-03" || query.Get("travelClass") != "" {
				t.Error("trip flight search lost itinerary filters")
			}
			payload = `{"data":[{"id":"go-flight","price":{"grandTotal":"90.5","currency":"EUR"},"itineraries":[{"duration":"PT3H","segments":[
{"departure":{"iataCode":"LHR","at":"2027-04-01T11:00:00"},"arrival":{"iataCode":"TLL","at":"2027-04-01T16:00:00"},"carrierCode":"GO","number":"04"}
]}]}]}`
		case "/v1/reference-data/locations/hotels/by-city":
			if query.Get("cityCode") != "TLL" {
				t.Error("hotel reference search used the wrong city")
			}
			payload = `{"data":[{"hotelId":"GOHOTEL","name":"Go hotel","rating":4}]}`
		case "/v3/shopping/hotel-offers":
			if query.Get("hotelIds") != "GOHOTEL" || query.Get("checkInDate") != "2027-04-01" || query.Get("checkOutDate") != "2027-04-03" {
				t.Error("hotel price query lost travel dates")
			}
			payload = `{"data":[{"hotel":` + offerHotel + `,"offers":[{"id":"go-hotel-offer","checkInDate":"2027-04-01","checkOutDate":"2027-04-03","price":{"total":"99.10","currency":"EUR"}}]}]}`
		case "/v1/reference-data/locations/cities":
			if query.Get("keyword") != "TLL" || query.Get("max") != "1" {
				t.Error("city coordinates lookup did not use itinerary destination")
			}
			payload = `{"data":[{"geoCode":{"latitude":59.43,"longitude":24.75}}]}`
		case "/v1/shopping/activities":
			if query.Get("latitude") != "59.43" || query.Get("longitude") != "24.75" {
				t.Error("activity search used the wrong geographic point")
			}
			payload = `{"data":[{"name":"omit invalid row"},{"id":"go-activity","name":"Go city walk","shortDescription":"Go old town walk","minimumDuration":"PT2H","geoCode":{"latitude":59.43,"longitude":24.75},"price":{"amount":"11.50","currencyCode":"EUR"},"pictures":["https://example.invalid/go-photo"],"bookingLink":"https://example.invalid/go-book"}]}`
		default:
			t.Error("trip search called an unexpected endpoint")
		}
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(server.Close)
	return server, &tokens, &calls
}

func TestAmadeusTripAggregationAndGeographicActivities(t *testing.T) {
	server, tokens, calls := amadeusTravelFixture(t, `{"hotelId":"GOHOTEL"}`)
	ctx := t.Context()
	p, err := amadeus.New(amadeus.Config{BaseURL: server.URL, ClientID: "go-trip-client", ClientSecret: "go-fixture-secret"})
	if err != nil {
		t.Fatal(err)
	}
	var registry bond.Registry
	if _, err := travel.GetProvider(&registry); !errors.Is(err, travel.ErrUnbonded) {
		t.Fatalf("unbonded travel = %v", err)
	}
	if err := travel.SetProvider(&registry, p); err != nil || !travel.HasProvider(&registry) {
		t.Fatalf("register travel provider: %v", err)
	}
	activities := true
	result, err := travel.SearchTripOptions(ctx, &registry, travel.TripOptions{Origin: "LHR", Destination: "TLL", DepartureDate: "2027-04-01", ReturnDate: "2027-04-03",
		Travelers: &travel.TravelerCounts{Adults: 2}, IncludeActivities: &activities, MaxResultsPerCategory: 1})
	if err != nil || len(result.Flights) != 1 || len(result.Hotels) != 1 || len(result.Activities) != 1 || result.Cars == nil || len(result.Cars) != 0 {
		t.Fatalf("trip result = %+v, %v", result, err)
	}
	if flight := result.Flights[0]; flight.ID != "go-flight" || flight.Price.Total != 90.5 || flight.Segments[0].FlightNumber != "04" || flight.Duration != "PT3H" {
		t.Fatalf("trip flight = %+v", flight)
	}
	if hotel := result.Hotels[0]; hotel.Name != "Go hotel" || hotel.Price.Total != 99.1 || hotel.Rating == nil || *hotel.Rating != 4 {
		t.Fatalf("trip hotel = %+v", hotel)
	}
	if activity := result.Activities[0]; activity.ID != "go-activity" || activity.Location == nil || activity.Price.Total != 11.5 || !strings.Contains(activity.BookingURL, "go-book") {
		t.Fatalf("trip activity = %+v", activity)
	}
	var input travel.ActivityOptions
	if err := json.Unmarshal([]byte(`{"destination":{"lat":59.43,"lon":24.75},"maxResults":1}`), &input); err != nil {
		t.Fatal(err)
	}
	if data, err := json.Marshal(input); err != nil || string(data) != `{"destination":{"lat":59.43,"lon":24.75},"maxResults":1}` {
		t.Fatalf("coordinate destination wire shape = %s, %v", data, err)
	}
	if local, err := travel.SearchActivities(ctx, &registry, input); err != nil || len(local) != 1 || calls.Load() != 7 || tokens.Load() != 1 {
		t.Fatalf("direct point search or shared OAuth session changed: %+v, %v", local, err)
	}
	if cars, err := travel.SearchCars(ctx, &registry, travel.CarsOptions{}); err != nil || cars == nil || len(cars) != 0 || calls.Load() != 7 {
		t.Fatalf("unsupported car API should resolve empty locally: %+v, %v", cars, err)
	}
}
