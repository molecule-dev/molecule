// Package geolocation defines provider-neutral geocoding and location lookups.
package geolocation

import (
	"context"
	"errors"
)

const Category = "geolocation"

type DistanceUnit string

const (
	Kilometres DistanceUnit = "km"
	Miles      DistanceUnit = "mi"
)

var (
	ErrCoordinates = errors.New("geolocation: coordinates are outside geographic bounds")
	ErrQuery       = errors.New("geolocation: invalid location query")
	ErrMissingKey  = errors.New("geolocation: provider credential is required")
	ErrUpstream    = errors.New("geolocation: upstream request failed")
	ErrRateLimit   = errors.New("geolocation: vendor rate limit")
)

// Coordinates is one WGS 84 point.
type Coordinates struct {
	Lat float64 `json:"lat"`
	Lng float64 `json:"lng"`
}

// Address lists optional geographic components.
type Address struct {
	StreetNumber string `json:"streetNumber,omitempty"`
	Street       string `json:"street,omitempty"`
	City         string `json:"city,omitempty"`
	State        string `json:"state,omitempty"`
	StateCode    string `json:"stateCode,omitempty"`
	Country      string `json:"country,omitempty"`
	CountryCode  string `json:"countryCode,omitempty"`
	PostalCode   string `json:"postalCode,omitempty"`
	County       string `json:"county,omitempty"`
	Neighborhood string `json:"neighborhood,omitempty"`
}

// Bounds is the extent of a geocoded feature.
type Bounds struct {
	Northeast Coordinates `json:"northeast"`
	Southwest Coordinates `json:"southwest"`
}

// Result associates an address and optional extent with a point.
type Result struct {
	Coordinates
	FormattedAddress string  `json:"formattedAddress"`
	Components       Address `json:"components"`
	PlaceID          string  `json:"placeId,omitempty"`
	Bounds           *Bounds `json:"bounds,omitempty"`
}

// AutocompleteOptions controls locality, language, and session grouping.
type AutocompleteOptions struct {
	Location     *Coordinates
	RadiusMetres int
	Countries    []string
	Limit        int
	Language     string
	SessionToken string

	// These flags distinguish explicit zero or empty options from provider defaults.
	LimitSet    bool `json:"-"`
	LanguageSet bool `json:"-"`
}

// Suggestion is a place prediction.
type Suggestion struct {
	PlaceID       string       `json:"placeId"`
	MainText      string       `json:"mainText"`
	SecondaryText string       `json:"secondaryText"`
	Description   string       `json:"description"`
	Location      *Coordinates `json:"location,omitempty"`
}

// Timezone records a location's standard and daylight saving UTC offsets.
type Timezone struct {
	ID        string `json:"timeZoneId"`
	Name      string `json:"timeZoneName"`
	RawOffset int    `json:"rawOffset"`
	DSTOffset int    `json:"dstOffset"`
}

// Provider provides geocoding and pure distance calculations.
type Provider interface {
	Geocode(context.Context, string) ([]Result, error)
	ReverseGeocode(context.Context, Coordinates) ([]Result, error)
	Distance(Coordinates, Coordinates, DistanceUnit) (float64, error)
}

type Autocompleter interface {
	Provider
	Autocomplete(context.Context, string, AutocompleteOptions) ([]Suggestion, error)
}

type TimezoneProvider interface {
	Provider
	Timezone(context.Context, Coordinates) (Timezone, error)
}
