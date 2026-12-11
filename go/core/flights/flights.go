// Package flights defines flight search, offer inspection, and repricing.
package flights

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "flights"

var ErrUnbonded = errors.New("flights provider is not configured")

type AirportCode string
type CarrierCode string
type ISODate string
type ISODateTime string
type ISODuration string
type CurrencyCode string
type OfferID string
type CabinClass string
type TravelerType string

const (
	Economy        CabinClass   = "economy"
	PremiumEconomy CabinClass   = "premium-economy"
	Business       CabinClass   = "business"
	First          CabinClass   = "first"
	Adult          TravelerType = "adult"
	Child          TravelerType = "child"
	HeldInfant     TravelerType = "held-infant"
	SeatedInfant   TravelerType = "seated-infant"
)

type Endpoint struct {
	Airport  AirportCode `json:"airport"`
	At       ISODateTime `json:"at"`
	Terminal *string     `json:"terminal"`
}

type Segment struct {
	Departure    Endpoint     `json:"departure"`
	Arrival      Endpoint     `json:"arrival"`
	Carrier      CarrierCode  `json:"carrier"`
	FlightNumber string       `json:"flightNumber"`
	Aircraft     *string      `json:"aircraft"`
	Duration     *ISODuration `json:"duration"`
}

type Offer struct {
	ID       OfferID      `json:"id"`
	Price    float64      `json:"price"`
	Currency CurrencyCode `json:"currency"`
	Segments []Segment    `json:"segments"`
	Duration ISODuration  `json:"duration"`
}

type OfferDetail struct {
	Offer
	TravelerPricings []TravelerPricing `json:"travelerPricings"`
}

type TravelerPricing struct {
	TravelerID   string       `json:"travelerId"`
	TravelerType TravelerType `json:"travelerType"`
	Price        float64      `json:"price"`
	Cabin        *CabinClass  `json:"cabin"`
}

type Pricing struct {
	OfferID          OfferID           `json:"offerId"`
	Price            float64           `json:"price"`
	Currency         CurrencyCode      `json:"currency"`
	TravelerPricings []TravelerPricing `json:"travelerPricings"`
	PricedAt         time.Time         `json:"pricedAt"`
}

type SearchOptions struct {
	Origin        AirportCode `json:"origin"`
	Destination   AirportCode `json:"destination"`
	DepartureDate ISODate     `json:"departureDate"`
	ReturnDate    ISODate     `json:"returnDate,omitempty"`
	Adults        int         `json:"adults,omitempty"`
	Children      int         `json:"children,omitempty"`
	Infants       int         `json:"infants,omitempty"`
	Cabin         CabinClass  `json:"cabin,omitempty"`
	MaxResults    int         `json:"maxResults,omitempty"`
}

type Provider interface {
	SearchFlights(context.Context, SearchOptions) ([]Offer, error)
	GetOffer(context.Context, OfferID) (OfferDetail, error)
	PriceOffer(context.Context, OfferID) (Pricing, error)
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

func SearchFlights(ctx context.Context, registry *bond.Registry, options SearchOptions) ([]Offer, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.SearchFlights(ctx, options)
}

func GetOffer(ctx context.Context, registry *bond.Registry, id OfferID) (OfferDetail, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return OfferDetail{}, err
	}
	return provider.GetOffer(ctx, id)
}

func PriceOffer(ctx context.Context, registry *bond.Registry, id OfferID) (Pricing, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Pricing{}, err
	}
	return provider.PriceOffer(ctx, id)
}
