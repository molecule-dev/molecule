package amadeus_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/flights/amadeus"
	"github.com/molecule-dev/molecule/go/core/flights"
)

func TestPublishedAmadeusFlightSearchAndPricingMatchGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_AMADEUS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published Amadeus flights provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute path for the Amadeus reference")
	}
	const id, secret = "go-flight-client", "go-flight-test-secret"
	var tokenCalls, searchCalls, priceCalls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/security/oauth2/token" {
			tokenCalls.Add(1)
			if r.Method != http.MethodPost || r.ParseForm() != nil || r.Form.Get("client_id") != id ||
				r.Form.Get("client_secret") != secret || r.Form.Get("grant_type") != "client_credentials" {
				t.Error("flight provider changed the OAuth request")
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, `{"access_token":"go-flight-token","expires_in":300,"token_type":"Bearer"}`)
			return
		}
		if r.Header.Get("Authorization") != "Bearer go-flight-token" {
			t.Error("flight provider did not use its own acquired token")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v2/shopping/flight-offers":
			searchCalls.Add(1)
			query := r.URL.Query()
			if query.Get("originLocationCode") != "TLL" || query.Get("destinationLocationCode") != "LHR" ||
				query.Get("departureDate") != "2027-02-18" || query.Get("returnDate") != "2027-02-22" ||
				query.Get("adults") != "2" || query.Get("children") != "1" || query.Get("infants") != "1" ||
				query.Get("travelClass") != "PREMIUM_ECONOMY" || query.Get("nonStop") != "false" {
				t.Error("search criteria changed on the flight offer wire")
			}
			if query.Get("max") == "6" {
				w.Header().Set("Retry-After", "12")
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			if query.Get("max") != "5" {
				t.Error("flight provider did not preserve the search limit")
			}
			_, _ = fmt.Fprintf(w, `{"data":[%s]}`, offerJSON(3, "201.50"))
		case "POST /v1/shopping/flight-offers/pricing":
			priceCalls.Add(1)
			var body struct {
				Data struct {
					Type string `json:"type"`
					Rows []struct {
						ID      string `json:"id"`
						Variant int    `json:"goVariant"`
					} `json:"flightOffers"`
				} `json:"data"`
			}
			if r.Header.Get("Content-Type") != "application/vnd.amadeus+json" || json.NewDecoder(r.Body).Decode(&body) != nil ||
				body.Data.Type != "flight-offers-pricing" || len(body.Data.Rows) != 1 || body.Data.Rows[0].ID != "1" || body.Data.Rows[0].Variant != 3 {
				t.Error("flight provider altered the cached offer during repricing")
			}
			_, _ = fmt.Fprintf(w, `{"data":{"flightOffers":[%s]}}`, offerJSON(3, "234.75"))
		default:
			t.Error("flight provider contacted an unexpected endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := amadeus.New(amadeus.Config{ClientID: id, ClientSecret: secret, BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	criteria := flights.SearchOptions{Origin: "TLL", Destination: "LHR", DepartureDate: "2027-02-18", ReturnDate: "2027-02-22",
		Adults: 2, Children: 1, Infants: 1, Cabin: flights.PremiumEconomy, MaxResults: 5}
	ctx := t.Context()
	offers, err := provider.SearchFlights(ctx, criteria)
	if err != nil || len(offers) != 1 {
		t.Fatal("Go flight search did not return the expected offer")
	}
	offerID := offers[0].ID
	detail, err := provider.GetOffer(ctx, offerID)
	if err != nil || detail.ID != offerID {
		t.Fatal("Go did not resolve the returned offer ID")
	}
	price, err := provider.PriceOffer(ctx, offerID)
	if err != nil || price.OfferID != offerID || time.Since(price.PricedAt).Abs() > time.Minute {
		t.Fatal("Go did not produce a current price for the requested offer")
	}
	var failure *amadeus.ServiceError
	if _, err := provider.PriceOffer(ctx, "go-unknown"); !errors.As(err, &failure) || failure.Code != amadeus.UnknownOffer {
		t.Fatal("Go looked up an unknown offer ID")
	}
	criteria.MaxResults = 6
	if _, err := provider.SearchFlights(ctx, criteria); !errors.As(err, &failure) || failure.Code != "RATE_LIMITED" || failure.RetryAfter != 12*time.Second || strings.Contains(err.Error(), secret) {
		t.Fatal("Go did not expose the safe rate-limit result")
	}
	// A caller passes back the ID returned by its provider. Compare the response independently of its encoding.
	offers[0].ID, detail.ID, price.OfferID = "go-reference", "go-reference", "go-reference"
	result, err := json.Marshal(map[string]any{"offers": offers, "detail": detail, "price": price, "secrets": amadeus.SecretDefinitions()})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedAmadeusFlights, server.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	stdout, err := command.Output()
	if err != nil {
		t.Fatal("the published Amadeus flights reference did not complete")
	}
	var goResult, reference map[string]any
	if json.Unmarshal(result, &goResult) != nil || json.Unmarshal(stdout, &reference) != nil {
		t.Fatal("flight offer results were not valid JSON")
	}
	for _, value := range []map[string]any{goResult, reference} {
		pricing, ok := value["price"].(map[string]any)
		if !ok {
			t.Fatal("flight results omitted the pricing object")
		}
		delete(pricing, "pricedAt")
	}
	if !reflect.DeepEqual(goResult, reference) || tokenCalls.Load() != 2 || searchCalls.Load() != 4 || priceCalls.Load() != 4 {
		t.Fatal("published and Go flights providers returned different offer, pricing, or credential records")
	}
}

const publishedAmadeusFlights = `
import assert from 'node:assert/strict';
import { createProvider, flightsAmadeusSecretDefinitions as secrets } from '@molecule/api-flights-amadeus';
const provider = createProvider({baseUrl:process.argv[1],clientId:'go-flight-client',clientSecret:'go-flight-test-secret'});
const criteria={origin:'TLL',destination:'LHR',departureDate:'2027-02-18',returnDate:'2027-02-22',adults:2,children:1,infants:1,cabin:'premium-economy',maxResults:5};
const offers=await provider.searchFlights(criteria);
assert.equal(offers.length,1);
const id=offers[0].id;
const detail=await provider.getOffer(id);
const price=await provider.priceOffer(id);
assert.equal(detail.id,id);
assert.equal(price.offerId,id);
assert.ok(Math.abs(Date.now()-price.pricedAt.getTime())<60_000);
await assert.rejects(provider.priceOffer('go-unknown'), error => error.code==='UNKNOWN_OFFER');
await assert.rejects(provider.searchFlights({...criteria,maxResults:6}), error => error.code==='RATE_LIMITED' && error.retryAfterSeconds===12 && !String(error).includes('go-flight-test-secret'));
offers[0].id=detail.id=price.offerId='go-reference';
process.stdout.write(JSON.stringify({offers,detail,price,secrets}));
`
