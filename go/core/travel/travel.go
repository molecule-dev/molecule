// Package travel defines the combined flight, hotel, activity, and car search contract.
package travel

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "travel"

var ErrUnbonded = errors.New("travel provider is not configured")

type LocationCode string
type CurrencyCode string
type ISODate string
type ISODateTime string
type ISODuration string
type OfferID string

type GeoLocation struct {
	Lat    float64  `json:"lat"`
	Lon    float64  `json:"lon"`
	Radius *float64 `json:"radius,omitempty"`
}

type TravelerCounts struct {
	Adults   int `json:"adults,omitempty"`
	Children int `json:"children,omitempty"`
	Infants  int `json:"infants,omitempty"`
}

type MoneyAmount struct {
	Total    float64      `json:"total"`
	Currency CurrencyCode `json:"currency"`
}

type FlightEndpoint struct {
	Airport  LocationCode `json:"airport"`
	At       ISODateTime  `json:"at"`
	Terminal *string      `json:"terminal"`
}

type FlightSegment struct {
	Departure    FlightEndpoint `json:"departure"`
	Arrival      FlightEndpoint `json:"arrival"`
	Carrier      string         `json:"carrier"`
	FlightNumber string         `json:"flightNumber"`
	Duration     *ISODuration   `json:"duration"`
}

type FlightOffer struct {
	ID       OfferID         `json:"id"`
	Price    MoneyAmount     `json:"price"`
	Segments []FlightSegment `json:"segments"`
	Duration ISODuration     `json:"duration"`
}

type HotelOffer struct {
	ID              OfferID     `json:"id"`
	HotelID         string      `json:"hotelId"`
	Name            string      `json:"name"`
	Price           MoneyAmount `json:"price"`
	CheckInDate     ISODate     `json:"checkInDate"`
	CheckOutDate    ISODate     `json:"checkOutDate"`
	Rating          *float64    `json:"rating,omitempty"`
	RoomDescription string      `json:"roomDescription,omitempty"`
	Refundable      *bool       `json:"refundable,omitempty"`
}

type CarOffer struct {
	ID                 OfferID      `json:"id"`
	Vendor             string       `json:"vendor"`
	VehicleDescription string       `json:"vehicleDescription"`
	Price              MoneyAmount  `json:"price"`
	PickupLocation     LocationCode `json:"pickupLocation"`
	PickupAt           ISODateTime  `json:"pickupAt"`
	ReturnAt           ISODateTime  `json:"returnAt"`
	UnlimitedMileage   *bool        `json:"unlimitedMileage,omitempty"`
}

type ActivityOffer struct {
	ID              OfferID      `json:"id"`
	Name            string       `json:"name"`
	Description     string       `json:"description,omitempty"`
	Price           MoneyAmount  `json:"price"`
	Location        *GeoLocation `json:"location,omitempty"`
	PictureURL      string       `json:"pictureUrl,omitempty"`
	BookingURL      string       `json:"bookingUrl,omitempty"`
	MinimumDuration ISODuration  `json:"minimumDuration,omitempty"`
}

type TripOptions struct {
	Origin                LocationCode    `json:"origin"`
	Destination           LocationCode    `json:"destination"`
	DepartureDate         ISODate         `json:"departureDate"`
	ReturnDate            ISODate         `json:"returnDate,omitempty"`
	Travelers             *TravelerCounts `json:"travelers,omitempty"`
	IncludeFlights        *bool           `json:"includeFlights,omitempty"`
	IncludeHotels         *bool           `json:"includeHotels,omitempty"`
	IncludeCars           *bool           `json:"includeCars,omitempty"`
	IncludeActivities     *bool           `json:"includeActivities,omitempty"`
	MaxResultsPerCategory int             `json:"maxResultsPerCategory,omitempty"`
}

type TripResult struct {
	Flights    []FlightOffer   `json:"flights"`
	Hotels     []HotelOffer    `json:"hotels"`
	Cars       []CarOffer      `json:"cars"`
	Activities []ActivityOffer `json:"activities"`
}

type Destination struct {
	City        LocationCode
	Coordinates *GeoLocation
}

var errDestination = errors.New("travel: exactly one destination city or a geographic point is required")

func (value Destination) MarshalJSON() ([]byte, error) {
	if value.City != "" && value.Coordinates == nil {
		return json.Marshal(value.City)
	}
	if value.City == "" && value.Coordinates != nil {
		return json.Marshal(value.Coordinates)
	}
	return nil, errDestination
}

func (value *Destination) UnmarshalJSON(data []byte) error {
	if strings.HasPrefix(strings.TrimSpace(string(data)), "{") {
		var point struct {
			Lat    *float64 `json:"lat"`
			Lon    *float64 `json:"lon"`
			Radius *float64 `json:"radius"`
		}
		if err := json.Unmarshal(data, &point); err != nil || point.Lat == nil || point.Lon == nil {
			return errDestination
		}
		*value = Destination{Coordinates: &GeoLocation{Lat: *point.Lat, Lon: *point.Lon, Radius: point.Radius}}
		return nil
	}
	var city LocationCode
	if err := json.Unmarshal(data, &city); err != nil || city == "" {
		return errDestination
	}
	*value = Destination{City: city}
	return nil
}

type Dates struct {
	Start ISODate `json:"start"`
	End   ISODate `json:"end"`
}

type ActivityOptions struct {
	Destination Destination `json:"destination"`
	Dates       *Dates      `json:"dates,omitempty"`
	MaxResults  int         `json:"maxResults,omitempty"`
}

type CarsOptions struct {
	PickupLocation  LocationCode `json:"pickupLocation"`
	PickupDate      ISODateTime  `json:"pickupDate"`
	ReturnDate      ISODateTime  `json:"returnDate"`
	DropoffLocation LocationCode `json:"dropoffLocation,omitempty"`
	MaxResults      int          `json:"maxResults,omitempty"`
}

type Provider interface {
	SearchTripOptions(context.Context, TripOptions) (TripResult, error)
	SearchActivities(context.Context, ActivityOptions) ([]ActivityOffer, error)
	SearchCars(context.Context, CarsOptions) ([]CarOffer, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func SearchTripOptions(ctx context.Context, registry *bond.Registry, options TripOptions) (TripResult, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return TripResult{}, err
	}
	return provider.SearchTripOptions(ctx, options)
}

func SearchActivities(ctx context.Context, registry *bond.Registry, options ActivityOptions) ([]ActivityOffer, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.SearchActivities(ctx, options)
}

func SearchCars(ctx context.Context, registry *bond.Registry, options CarsOptions) ([]CarOffer, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.SearchCars(ctx, options)
}
