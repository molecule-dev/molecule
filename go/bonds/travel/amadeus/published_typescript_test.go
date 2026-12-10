package amadeus_test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/travel/amadeus"
	"github.com/molecule-dev/molecule/go/core/travel"
)

func TestPublishedAmadeusTripAndActivitiesMatchGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_AMADEUS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned published Amadeus travel provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute path for the Amadeus reference")
	}
	server, tokens, calls := amadeusTravelFixture(t, `{"hotelId":"GOHOTEL","name":"Go hotel","rating":4}`)
	provider, err := amadeus.New(amadeus.Config{BaseURL: server.URL, ClientID: "go-trip-client", ClientSecret: "go-fixture-secret"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	include := true
	trip, err := provider.SearchTripOptions(ctx, travel.TripOptions{Origin: "LHR", Destination: "TLL", DepartureDate: "2027-04-01", ReturnDate: "2027-04-03",
		Travelers: &travel.TravelerCounts{Adults: 2}, IncludeActivities: &include, IncludeCars: &include, MaxResultsPerCategory: 1})
	if err != nil || len(trip.Flights) != 1 || len(trip.Hotels) != 1 || len(trip.Activities) != 1 || len(trip.Cars) != 0 {
		t.Fatal("the Go provider did not return the fixture itinerary")
	}
	city, err := provider.SearchActivities(ctx, travel.ActivityOptions{Destination: travel.Destination{City: "TLL"}, MaxResults: 1})
	if err != nil || len(city) != 1 {
		t.Fatal("the Go provider did not resolve the city activity result")
	}
	nearby, err := provider.SearchActivities(ctx, travel.ActivityOptions{Destination: travel.Destination{Coordinates: &travel.GeoLocation{Lat: 59.43, Lon: 24.75}}, MaxResults: 1})
	if err != nil || len(nearby) != 1 {
		t.Fatal("the Go provider did not resolve the coordinate activity result")
	}
	cars, err := provider.SearchCars(ctx, travel.CarsOptions{})
	if err != nil || len(cars) != 0 || calls.Load() != 9 {
		t.Fatal("the unsupported car inventory operation called the vendor")
	}
	goJSON, err := json.Marshal(map[string]any{"trip": trip, "city": city, "nearby": nearby, "cars": cars, "secrets": amadeus.SecretDefinitions()})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedAmadeusTravel, server.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	stdout, err := command.Output()
	var goValue, reference any
	if err != nil || json.Unmarshal(goJSON, &goValue) != nil || json.Unmarshal(stdout, &reference) != nil {
		t.Fatal("the published travel provider did not produce valid reference results")
	}
	if !reflect.DeepEqual(goValue, reference) || tokens.Load() != 2 || calls.Load() != 18 {
		t.Fatal("the trip, activity, vehicle, or configuration results differ from the published provider")
	}
}

const publishedAmadeusTravel = `
import {createProvider, travelAmadeusSecretDefinitions as secrets} from '@molecule/api-travel-amadeus';
const provider=createProvider({baseUrl:process.argv[1],clientId:'go-trip-client',clientSecret:'go-fixture-secret'});
const trip=await provider.searchTripOptions({origin:'LHR',destination:'TLL',departureDate:'2027-04-01',returnDate:'2027-04-03',travelers:{adults:2},includeActivities:true,includeCars:true,maxResultsPerCategory:1});
const city=await provider.searchActivities({destination:'TLL',maxResults:1});
const nearby=await provider.searchActivities({destination:{lat:59.43,lon:24.75},maxResults:1});
const cars=await provider.searchCars({});
process.stdout.write(JSON.stringify({trip,city,nearby,cars,secrets}));
`
