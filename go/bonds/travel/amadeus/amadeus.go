// Package amadeus combines Amadeus flight, hotel, and activity searches.
package amadeus

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	flightbond "github.com/molecule-dev/molecule/go/bonds/flights/amadeus"
	hotelbond "github.com/molecule-dev/molecule/go/bonds/hotels/amadeus"
	"github.com/molecule-dev/molecule/go/core/flights"
	"github.com/molecule-dev/molecule/go/core/hotels"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/travel"
	"github.com/molecule-dev/molecule/go/internal/amadeuswire"
	"golang.org/x/sync/errgroup"
)

type Config = amadeuswire.Config
type ServiceError = amadeuswire.Error

type Provider struct{ client *amadeuswire.Client }

// SecretDefinitions describes the shared Amadeus credentials used by this bond.
func SecretDefinitions() []secrets.Definition { return amadeuswire.SecretDefinitions() }

var _ travel.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	client, err := amadeuswire.New(config)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "amadeus" }

func (p *Provider) SearchTripOptions(ctx context.Context, options travel.TripOptions) (travel.TripResult, error) {
	if err := ctx.Err(); err != nil {
		return travel.TripResult{}, err
	}
	result := travel.TripResult{Flights: []travel.FlightOffer{}, Hotels: []travel.HotelOffer{}, Cars: []travel.CarOffer{}, Activities: []travel.ActivityOffer{}}
	lookupFlights := flag(options.IncludeFlights, true)
	wantHotels := flag(options.IncludeHotels, true) && options.ReturnDate != ""
	lookupHotels := wantHotels && options.ReturnDate != options.DepartureDate
	lookupActivities := flag(options.IncludeActivities, false)
	travelers := travel.TravelerCounts{}
	if options.Travelers != nil {
		travelers = *options.Travelers
	}
	if travelers.Adults == 0 {
		travelers.Adults = 1
	}
	city := strings.ToUpper(string(options.Destination))
	origin := strings.ToUpper(string(options.Origin))
	if options.MaxResultsPerCategory < 0 || travelers.Adults < 1 || travelers.Adults > 9 || travelers.Children < 0 || travelers.Children > 9-travelers.Adults ||
		travelers.Infants < 0 || travelers.Infants > travelers.Adults || (lookupFlights || lookupHotels || lookupActivities) && !iataCode.MatchString(city) ||
		lookupFlights && (!iataCode.MatchString(origin) || origin == city) || (lookupFlights || wantHotels) && !validTripDates(options) {
		return travel.TripResult{}, invalidInput()
	}
	group, ctx := errgroup.WithContext(ctx)
	if lookupFlights {
		group.Go(func() error {
			value, err := p.flights(ctx, origin, city, options, travelers)
			result.Flights = value
			return err
		})
	}
	if lookupHotels {
		group.Go(func() error {
			value, err := p.hotels(ctx, city, options, travelers.Adults)
			result.Hotels = value
			return err
		})
	}
	if lookupActivities {
		group.Go(func() error {
			value, err := p.SearchActivities(ctx, travel.ActivityOptions{
				Destination: travel.Destination{City: travel.LocationCode(city)}, MaxResults: options.MaxResultsPerCategory})
			result.Activities = value
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return travel.TripResult{}, err
	}
	return result, nil
}

func flag(option *bool, fallback bool) bool {
	if option != nil {
		return *option
	}
	return fallback
}

func validTripDates(options travel.TripOptions) bool {
	if _, err := time.Parse(time.DateOnly, string(options.DepartureDate)); err != nil {
		return false
	}
	if options.ReturnDate == "" {
		return true
	}
	_, err := time.Parse(time.DateOnly, string(options.ReturnDate))
	return err == nil && options.ReturnDate >= options.DepartureDate
}

func (p *Provider) flights(ctx context.Context, origin, city string, options travel.TripOptions, travelers travel.TravelerCounts) ([]travel.FlightOffer, error) {
	params := url.Values{"originLocationCode": {origin}, "destinationLocationCode": {city}, "departureDate": {string(options.DepartureDate)},
		"adults": {strconv.Itoa(travelers.Adults)}}
	if options.ReturnDate != "" {
		params.Set("returnDate", string(options.ReturnDate))
	}
	for key, value := range map[string]int{"children": travelers.Children, "infants": travelers.Infants, "max": min(options.MaxResultsPerCategory, 250)} {
		if value > 0 {
			params.Set(key, strconv.Itoa(value))
		}
	}
	type flightsResponse struct {
		Data []json.RawMessage `json:"data"`
	}
	response, err := amadeuswire.Request[flightsResponse](ctx, p.client, http.MethodGet, "/v2/shopping/flight-offers", params, nil)
	if err != nil {
		return nil, err
	}
	if len(response.Data) > 250 {
		return nil, &ServiceError{Code: amadeuswire.UpstreamError, Status: http.StatusBadGateway}
	}
	if limit := options.MaxResultsPerCategory; limit > 0 && len(response.Data) > limit {
		response.Data = response.Data[:limit]
	}
	result := make([]travel.FlightOffer, 0, len(response.Data))
	for _, raw := range response.Data {
		item, err := flightbond.DecodeSearchOffer(raw)
		if err != nil {
			return nil, err
		}
		segments := make([]travel.FlightSegment, len(item.Segments))
		for i, segment := range item.Segments {
			segments[i] = travel.FlightSegment{Departure: flightEndpoint(segment.Departure), Arrival: flightEndpoint(segment.Arrival),
				Carrier: string(segment.Carrier), FlightNumber: segment.FlightNumber, Duration: (*travel.ISODuration)(segment.Duration)}
		}
		result = append(result, travel.FlightOffer{ID: travel.OfferID(item.ID), Price: travel.MoneyAmount{Total: item.Price, Currency: travel.CurrencyCode(item.Currency)},
			Segments: segments, Duration: travel.ISODuration(item.Duration)})
	}
	return result, nil
}

func flightEndpoint(value flights.Endpoint) travel.FlightEndpoint {
	return travel.FlightEndpoint{Airport: travel.LocationCode(value.Airport), At: travel.ISODateTime(value.At), Terminal: value.Terminal}
}

func (p *Provider) hotels(ctx context.Context, city string, options travel.TripOptions, adults int) ([]travel.HotelOffer, error) {
	limit := options.MaxResultsPerCategory
	if limit == 0 {
		limit = 20
	}
	criteria := hotels.OfferCriteria{CheckInDate: hotels.ISODate(options.DepartureDate), CheckOutDate: hotels.ISODate(options.ReturnDate), Adults: adults}
	items, err := hotelbond.CityOffers(ctx, p.client, hotels.CityCode(city), criteria, min(limit, 250))
	if err != nil {
		return nil, err
	}
	result := make([]travel.HotelOffer, len(items))
	for i, item := range items {
		result[i] = travel.HotelOffer{ID: travel.OfferID(item.OfferID), HotelID: string(item.HotelID), Name: item.HotelName,
			Price: travel.MoneyAmount{Total: item.Price.Total, Currency: travel.CurrencyCode(item.Price.Currency)}, Rating: item.Rating,
			CheckInDate: travel.ISODate(item.CheckInDate), CheckOutDate: travel.ISODate(item.CheckOutDate), RoomDescription: item.RoomDescription, Refundable: item.Refundable}
	}
	return result, nil
}

var iataCode = regexp.MustCompile(`^[A-Z]{3}$`)
var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)

type point struct {
	Latitude  *float64 `json:"latitude"`
	Longitude *float64 `json:"longitude"`
}

func (g *point) location() *travel.GeoLocation {
	if g == nil || g.Latitude == nil || g.Longitude == nil || !validPoint(*g.Latitude, *g.Longitude) {
		return nil
	}
	return &travel.GeoLocation{Lat: *g.Latitude, Lon: *g.Longitude}
}

func validPoint(lat, lon float64) bool { return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 }

func (p *Provider) SearchActivities(ctx context.Context, options travel.ActivityOptions) ([]travel.ActivityOffer, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	location := options.Destination.Coordinates
	hasCity := options.Destination.City != ""
	if options.MaxResults < 0 || hasCity == (location != nil) {
		return nil, invalidInput()
	}
	if location == nil {
		city := strings.ToUpper(string(options.Destination.City))
		if !iataCode.MatchString(city) {
			return nil, invalidInput()
		}
		var err error
		location, err = p.cityPoint(ctx, city)
		if err != nil {
			return nil, err
		}
		if location == nil {
			return []travel.ActivityOffer{}, nil
		}
	}
	if !validPoint(location.Lat, location.Lon) {
		return nil, invalidInput()
	}
	params := url.Values{"latitude": {strconv.FormatFloat(location.Lat, 'f', -1, 64)}, "longitude": {strconv.FormatFloat(location.Lon, 'f', -1, 64)}}
	rows, err := amadeuswire.Request[struct {
		Data []activityRow `json:"data"`
	}](ctx, p.client, http.MethodGet, "/v1/shopping/activities", params, nil)
	if err != nil {
		return nil, err
	}
	limit := options.MaxResults
	if limit == 0 {
		limit = 512
	}
	result := make([]travel.ActivityOffer, 0, min(len(rows.Data), limit))
	for _, row := range rows.Data {
		if offer, ok := row.offer(); ok {
			result = append(result, offer)
			if len(result) == limit {
				break
			}
		}
	}
	return result, nil
}

func (p *Provider) cityPoint(ctx context.Context, city string) (*travel.GeoLocation, error) {
	response, err := amadeuswire.Request[struct {
		Data []struct {
			Geo *point `json:"geoCode"`
		} `json:"data"`
	}](ctx, p.client, http.MethodGet,
		"/v1/reference-data/locations/cities", url.Values{"keyword": {city}, "max": {"1"}}, nil)
	if err != nil {
		return nil, err
	}
	for _, row := range response.Data {
		if location := row.Geo.location(); location != nil {
			return location, nil
		}
	}
	return nil, nil
}

type activityRow struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	ShortDescription string   `json:"shortDescription"`
	Description      string   `json:"description"`
	Geo              *point   `json:"geoCode"`
	Pictures         []string `json:"pictures"`
	Booking          string   `json:"bookingLink"`
	MinimumDuration  string   `json:"minimumDuration"`
	Price            struct {
		Amount   string `json:"amount"`
		Currency string `json:"currencyCode"`
	} `json:"price"`
}

func (row activityRow) offer() (travel.ActivityOffer, bool) {
	value, err := strconv.ParseFloat(row.Price.Amount, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value < 0 || row.ID == "" || row.Name == "" || !currencyCode.MatchString(row.Price.Currency) {
		return travel.ActivityOffer{}, false
	}
	description := row.ShortDescription
	if description == "" {
		description = row.Description
	}
	var picture string
	if len(row.Pictures) > 0 {
		picture = publicURL(row.Pictures[0])
	}
	return travel.ActivityOffer{ID: travel.OfferID(row.ID), Name: row.Name, Description: description,
		Price: travel.MoneyAmount{Total: value, Currency: travel.CurrencyCode(row.Price.Currency)}, Location: row.Geo.location(),
		PictureURL: picture, BookingURL: publicURL(row.Booking), MinimumDuration: travel.ISODuration(row.MinimumDuration)}, true
}

func publicURL(raw string) string {
	value, err := url.Parse(raw)
	if err != nil || value.Scheme != "https" && value.Scheme != "http" || value.Hostname() == "" || value.User != nil {
		return ""
	}
	return raw
}

func (*Provider) SearchCars(ctx context.Context, _ travel.CarsOptions) ([]travel.CarOffer, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return []travel.CarOffer{}, nil
}

func invalidInput() error {
	return &ServiceError{Code: amadeuswire.UpstreamError, Status: http.StatusBadRequest}
}
