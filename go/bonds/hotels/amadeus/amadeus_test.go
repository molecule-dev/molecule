package amadeus_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/hotels/amadeus"
	"github.com/molecule-dev/molecule/go/core/hotels"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestAmadeusHotelBatchesOffersAndBookingRefusal(t *testing.T) {
	var tokens, locations, prices atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		query := r.URL.Query()
		switch r.URL.Path {
		case "/v1/security/oauth2/token":
			tokens.Add(1)
			_, _ = w.Write([]byte(`{"access_token":"go-hotel-token","expires_in":300}`))
		case "/v1/reference-data/locations/hotels/by-geocode":
			locations.Add(1)
			if r.Header.Get("Authorization") != "Bearer go-hotel-token" || query.Get("latitude") != "59.43" || query.Get("longitude") != "24.75" ||
				query.Get("radius") != "5" || query.Get("ratings") != "3,4" || query.Get("cityCode") != "" {
				t.Error("hotel reference search did not prioritize the coordinates")
			}
			rows := make([]map[string]any, 0, 22)
			rows = append(rows, map[string]any{"hotelId": "GOHOTEL00", "name": "Go Hotel", "iataCode": "TLL", "rating": "4",
				"geoCode": map[string]any{"latitude": 59.43, "longitude": 24.75}, "distance": map[string]any{"value": 0.5},
				"address": map[string]any{"countryCode": "EE", "cityName": "Tallinn", "lines": []string{"Go Street", "2"}}})
			for i := 1; i <= 20; i++ {
				rows = append(rows, map[string]any{"hotelId": fmt.Sprintf("GOHOTEL%02d", i)})
			}
			rows = append(rows, map[string]any{"hotelId": "GOHOTEL00"})
			_ = json.NewEncoder(w).Encode(map[string]any{"data": rows})
		case "/v3/shopping/hotel-offers":
			n := prices.Add(1)
			if r.Header.Get("Authorization") != "Bearer go-hotel-token" || query.Get("checkInDate") != "2027-02-18" ||
				query.Get("checkOutDate") != "2027-02-20" || query.Get("adults") != "2" {
				t.Error("hotel rates lost dates, occupancy, or authorization")
			}
			switch n {
			case 1:
				if ids := strings.Split(query.Get("hotelIds"), ","); len(ids) != 20 || ids[0] != "GOHOTEL00" || query.Get("roomQuantity") != "2" {
					t.Error("first hotel rate batch did not include the correct 20 ids and room count")
				}
			case 2:
				if query.Get("hotelIds") != "GOHOTEL20" || query.Get("roomQuantity") != "2" {
					t.Error("last hotel rate batch did not contain its remaining id")
				}
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			case 3:
				if query.Get("hotelIds") != "GOHOTEL00" || query.Get("roomQuantity") != "" {
					t.Error("explicit offer request included unrelated filters")
				}
			default:
				t.Error("unexpected repeated hotel pricing request")
			}
			_, _ = w.Write([]byte(`{"data":[
{"hotel":{"hotelId":"GOHOTEL00"},"offers":[
  {"id":"go-high-rate","checkInDate":"2027-02-18","checkOutDate":"2027-02-20","price":{"total":"130.25","currency":"EUR"},"room":{"description":{"text":"Go room"}},"guests":{"adults":2},"rateCode":"FLEX","policies":{"cancellations":[]}},
  {"id":"go-low-rate","checkInDate":"2027-02-18","checkOutDate":"2027-02-20","price":{"total":"120.25","currency":"EUR"},"policies":{"cancellations":[{"amount":"10.00"}]}},
  {"id":"go-invalid","checkInDate":"2027-02-18","checkOutDate":"2027-02-20","price":{"total":"NaN","currency":"EUR"}}
]},
{"hotel":{"hotelId":"GOOUTSIDE"},"offers":[{"id":"go-other-property","checkInDate":"2027-02-18","checkOutDate":"2027-02-20","price":{"total":"12","currency":"EUR"}}]}
]}`))
		default:
			t.Error("unexpected hotel service request")
		}
	}))
	defer server.Close()
	ctx := t.Context()
	p, err := amadeus.New(amadeus.Config{BaseURL: server.URL, ClientID: "go-client", ClientSecret: "go-fixture-secret"})
	if err != nil {
		t.Fatal(err)
	}
	var registry bond.Registry
	if _, err := hotels.GetProvider(&registry); !errors.Is(err, hotels.ErrUnbonded) {
		t.Fatalf("unbonded hotel provider error = %v", err)
	}
	if err := hotels.SetProvider(&registry, p); err != nil || !hotels.HasProvider(&registry) {
		t.Fatalf("register hotel provider: %v", err)
	}
	radius := 5.0
	criteria := hotels.SearchCriteria{CityCode: "TLL", Location: &hotels.GeoLocation{Lat: 59.43, Lon: 24.75, Radius: &radius},
		CheckInDate: "2027-02-18", CheckOutDate: "2027-02-20", Adults: 2, Rooms: 2, Ratings: []int{3, 4}}
	result, err := hotels.SearchHotels(ctx, &registry, criteria)
	if err != nil || len(result) != 21 || result[0].Name != "Go Hotel" || result[0].Address == nil || result[0].Address.Line != "Go Street, 2" ||
		result[0].Rating == nil || *result[0].Rating != 4 || result[0].FromPrice == nil || result[0].FromPrice.Total != 120.25 || result[20].FromPrice != nil {
		t.Fatalf("hotel search normalization or partial pricing = %+v, %v", result, err)
	}
	offers, err := hotels.GetHotelOffers(ctx, &registry, "GOHOTEL00", hotels.OfferCriteria{CheckInDate: criteria.CheckInDate, CheckOutDate: criteria.CheckOutDate, Adults: 2})
	if err != nil || len(offers) != 2 || offers[0].RoomDescription != "Go room" || offers[0].Refundable == nil || !*offers[0].Refundable ||
		offers[1].Refundable == nil || *offers[1].Refundable || offers[1].Price.Total != 120.25 {
		t.Fatalf("priced hotel offers = %+v, %v", offers, err)
	}
	var service *amadeus.ServiceError
	if _, err := hotels.BookHotel(ctx, &registry, "go-low-rate", hotels.GuestInfo{}); !errors.As(err, &service) || service.Code != amadeus.BookingNotSupported {
		t.Fatalf("direct booking error = %v", err)
	}
	criteria.CheckOutDate = "2027-02-30"
	if _, err := p.SearchHotels(ctx, criteria); !errors.As(err, &service) || service.Status != http.StatusBadRequest ||
		tokens.Load() != 1 || locations.Load() != 1 || prices.Load() != 3 {
		t.Fatalf("invalid hotel dates or booking called upstream: %v", err)
	}
}
