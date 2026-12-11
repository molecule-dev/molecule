// Package hotels defines a common interface for hotel inventory and offers.
package hotels

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "hotels"

var ErrUnbonded = errors.New("hotel provider is not configured")

type HotelID string
type OfferID string
type CityCode string
type CurrencyCode string
type ISODate string

type GeoLocation struct {
	Lat    float64  `json:"lat"`
	Lon    float64  `json:"lon"`
	Radius *float64 `json:"radius,omitempty"`
}

type SearchCriteria struct {
	CityCode     CityCode     `json:"cityCode,omitempty"`
	Location     *GeoLocation `json:"location,omitempty"`
	CheckInDate  ISODate      `json:"checkInDate"`
	CheckOutDate ISODate      `json:"checkOutDate"`
	Adults       int          `json:"adults,omitempty"`
	Rooms        int          `json:"rooms,omitempty"`
	Ratings      []int        `json:"ratings,omitempty"`
}

type OfferCriteria struct {
	CheckInDate  ISODate `json:"checkInDate"`
	CheckOutDate ISODate `json:"checkOutDate"`
	Adults       int     `json:"adults,omitempty"`
}

type Address struct {
	CountryCode string `json:"countryCode,omitempty"`
	CityName    string `json:"cityName,omitempty"`
	Line        string `json:"line,omitempty"`
	PostalCode  string `json:"postalCode,omitempty"`
}

type SearchResult struct {
	HotelID   HotelID  `json:"hotelId"`
	Name      string   `json:"name"`
	CityCode  CityCode `json:"cityCode,omitempty"`
	Rating    *float64 `json:"rating,omitempty"`
	Latitude  *float64 `json:"latitude,omitempty"`
	Longitude *float64 `json:"longitude,omitempty"`
	Address   *Address `json:"address,omitempty"`
	Distance  *float64 `json:"distance,omitempty"`
	FromPrice *Price   `json:"fromPrice,omitempty"`
}

type Price struct {
	Total    float64      `json:"total"`
	Currency CurrencyCode `json:"currency"`
}

type Offer struct {
	OfferID         OfferID `json:"offerId"`
	HotelID         HotelID `json:"hotelId"`
	CheckInDate     ISODate `json:"checkInDate"`
	CheckOutDate    ISODate `json:"checkOutDate"`
	Price           Price   `json:"price"`
	RoomDescription string  `json:"roomDescription,omitempty"`
	Adults          *int    `json:"adults,omitempty"`
	Refundable      *bool   `json:"refundable,omitempty"`
	RateCode        string  `json:"rateCode,omitempty"`
}

type GuestInfo struct {
	FirstName string `json:"firstName"`
	LastName  string `json:"lastName"`
	Email     string `json:"email"`
	Phone     string `json:"phone,omitempty"`
}

type Booking struct {
	BookingID          string    `json:"bookingId"`
	HotelID            HotelID   `json:"hotelId"`
	OfferID            OfferID   `json:"offerId"`
	Price              Price     `json:"price"`
	CheckInDate        ISODate   `json:"checkInDate"`
	CheckOutDate       ISODate   `json:"checkOutDate"`
	Guest              GuestInfo `json:"guest"`
	ConfirmationNumber string    `json:"confirmationNumber,omitempty"`
}

type Provider interface {
	SearchHotels(context.Context, SearchCriteria) ([]SearchResult, error)
	GetHotelOffers(context.Context, HotelID, OfferCriteria) ([]Offer, error)
	BookHotel(context.Context, OfferID, GuestInfo) (Booking, error)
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

func SearchHotels(ctx context.Context, registry *bond.Registry, criteria SearchCriteria) ([]SearchResult, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.SearchHotels(ctx, criteria)
}

func GetHotelOffers(ctx context.Context, registry *bond.Registry, id HotelID, criteria OfferCriteria) ([]Offer, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetHotelOffers(ctx, id, criteria)
}

func BookHotel(ctx context.Context, registry *bond.Registry, id OfferID, guest GuestInfo) (Booking, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Booking{}, err
	}
	return provider.BookHotel(ctx, id, guest)
}
