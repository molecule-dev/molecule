package amadeus_test

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/hotels/amadeus"
	"github.com/molecule-dev/molecule/go/core/hotels"
)

func TestPublishedAmadeusHotelRatesAndBookingMatchGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_AMADEUS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published Amadeus hotel provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute path for the Amadeus reference")
	}
	const cityResult = `{"data":[{"hotelId":"GOHOTEL00","name":"Go Hotel","iataCode":"TLL","rating":"4","geoCode":{"latitude":59.43,"longitude":24.75},"distance":{"value":0.5},"address":{"countryCode":"EE","cityName":"Tallinn","lines":["Go Street","2"],"postalCode":"10111"}}]}`
	const nearResult = `{"data":[{"hotelId":"GOHOTEL01","iataCode":"TLL","distance":{"value":0}}]}`
	const rates = `{"data":[{"hotel":{"hotelId":"GOHOTEL00"},"offers":[
		{"id":"go-flex","checkInDate":"2027-02-18","checkOutDate":"2027-02-20","price":{"total":"130.25","currency":"EUR"},"room":{"description":{"text":"Go Room"}},"guests":{"adults":2},"rateCode":"FLEX","policies":{"cancellations":[]}},
		{"id":"go-basic","checkInDate":"2027-02-18","checkOutDate":"2027-02-20","price":{"total":"120.25","currency":"EUR"},"policies":{"cancellations":[{"numberOfNights":1,"amount":"10.00"}]}},
		{"id":"go-invalid","checkInDate":"2027-02-18","checkOutDate":"2027-02-20","price":{"total":"NaN","currency":"EUR"}}
	]}]}`
	var tokenCalls, cityCalls, nearbyCalls, availabilityCalls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/v1/security/oauth2/token" {
			tokenCalls.Add(1)
			if r.ParseForm() != nil || r.Form.Get("client_id") != "go-hotel-client" || r.Form.Get("client_secret") != "go-hotel-test-secret" || r.Form.Get("grant_type") != "client_credentials" {
				t.Error("hotel client changed the OAuth request")
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, `{"access_token":"go-hotel-session","expires_in":300,"token_type":"Bearer"}`)
			return
		}
		if r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer go-hotel-session" {
			t.Error("hotel client did not use its own OAuth session")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		query := r.URL.Query()
		switch r.URL.Path {
		case "/v1/reference-data/locations/hotels/by-city":
			cityCalls.Add(1)
			if query.Get("cityCode") != "TLL" || query.Get("ratings") != "3,4" {
				t.Error("hotel city lookup lost city or rating criteria")
			}
			_, _ = io.WriteString(w, cityResult)
		case "/v1/reference-data/locations/hotels/by-geocode":
			nearbyCalls.Add(1)
			if query.Get("cityCode") != "" || query.Get("latitude") != "59.43" || query.Get("longitude") != "24.75" || query.Get("radius") != "5" {
				t.Error("hotel geocode lookup lost its location or radius")
			}
			_, _ = io.WriteString(w, nearResult)
		case "/v3/shopping/hotel-offers":
			availabilityCalls.Add(1)
			if query.Get("checkInDate") != "2027-02-18" || query.Get("checkOutDate") != "2027-02-20" || query.Get("adults") != "2" {
				t.Error("hotel availability did not preserve the stay criteria")
			}
			switch query.Get("hotelIds") {
			case "GOHOTEL00":
				rooms := query.Get("roomQuantity")
				if rooms != "" && rooms != "2" {
					t.Error("hotel availability changed the room count")
				}
				_, _ = io.WriteString(w, rates)
			case "GOHOTEL01":
				w.WriteHeader(http.StatusServiceUnavailable)
			default:
				t.Error("hotel availability requested an unexpected property")
				w.WriteHeader(http.StatusNotFound)
			}
		default:
			t.Error("hotel client contacted an unexpected endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	ctx := t.Context()
	provider, err := amadeus.New(amadeus.Config{ClientID: "go-hotel-client", ClientSecret: "go-hotel-test-secret", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	criteria := hotels.SearchCriteria{CityCode: "TLL", CheckInDate: "2027-02-18", CheckOutDate: "2027-02-20", Adults: 2, Rooms: 2, Ratings: []int{3, 4}}
	city, err := provider.SearchHotels(ctx, criteria)
	if err != nil || len(city) != 1 || city[0].FromPrice == nil || city[0].FromPrice.Total != 120.25 {
		t.Fatal("Go city lookup did not enrich the hotel with its lowest valid rate")
	}
	radius := 5.0
	criteria.Location = &hotels.GeoLocation{Lat: 59.43, Lon: 24.75, Radius: &radius}
	nearby, err := provider.SearchHotels(ctx, criteria)
	if err != nil || len(nearby) != 1 || nearby[0].FromPrice != nil {
		t.Fatal("Go did not preserve the geocode hit when enrichment failed")
	}
	offers, err := provider.GetHotelOffers(ctx, "GOHOTEL00", hotels.OfferCriteria{CheckInDate: criteria.CheckInDate, CheckOutDate: criteria.CheckOutDate, Adults: 2})
	if err != nil || len(offers) != 2 {
		t.Fatal("Go did not return two valid hotel offers")
	}
	var failure *amadeus.ServiceError
	if _, err := provider.BookHotel(ctx, offers[0].OfferID, hotels.GuestInfo{}); !errors.As(err, &failure) || failure.Code != amadeus.BookingNotSupported {
		t.Fatal("the hotel client did not refuse direct booking locally")
	}
	goJSON, err := json.Marshal(map[string]any{"city": city, "nearby": nearby, "offers": offers, "secrets": amadeus.SecretDefinitions()})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedAmadeusHotels, server.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	stdout, err := command.Output()
	var goResult, reference any
	if err != nil || json.Unmarshal(goJSON, &goResult) != nil || json.Unmarshal(stdout, &reference) != nil || !reflect.DeepEqual(goResult, reference) ||
		tokenCalls.Load() != 2 || cityCalls.Load() != 2 || nearbyCalls.Load() != 2 || availabilityCalls.Load() != 6 {
		t.Fatal("published and Go hotel providers disagreed on search, rates, or booking refusal")
	}
}

const publishedAmadeusHotels = `
import assert from 'node:assert/strict';
import { createProvider, hotelsAmadeusSecretDefinitions as secrets } from '@molecule/api-hotels-amadeus';
const provider=createProvider({baseUrl:process.argv[1],clientId:'go-hotel-client',clientSecret:'go-hotel-test-secret'});
const stay={checkInDate:'2027-02-18',checkOutDate:'2027-02-20',adults:2};
const criteria={...stay,cityCode:'TLL',rooms:2,ratings:[3,4]};
const city=await provider.searchHotels(criteria);
const nearby=await provider.searchHotels({...criteria,location:{lat:59.43,lon:24.75,radius:5}});
const offers=await provider.getHotelOffers('GOHOTEL00',stay);
await assert.rejects(provider.bookHotel(offers[0].offerId,{}), error => error.cause?.code==='BOOKING_NOT_SUPPORTED');
process.stdout.write(JSON.stringify({city,nearby,offers,secrets}));
`
