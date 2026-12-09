// Package google implements Google Maps geocoding, Places, and timezone lookup.
package google

import (
	"context"
	"errors"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/geowire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey                    string `json:"-"`
	BaseURL, Language, Region string
	Timeout                   time.Duration
	Client                    httpclient.Client `json:"-"`
	Clock                     func() time.Time  `json:"-"`
}

type Provider struct {
	key, language, region string
	transport             vendorwire.Transport
	clock                 func() time.Time
}

var _ geolocation.Autocompleter = (*Provider)(nil)
var _ geolocation.TimezoneProvider = (*Provider)(nil)

const officialAPI = "https://maps.googleapis.com"

// ErrRequestDenied reports a rejection by the configured Google Maps project.
var ErrRequestDenied = errors.New("google maps: vendor denied the request")

func (Config) String() string        { return "Google Maps geolocation configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Google Maps geolocation provider" }
func (p *Provider) GoString() string { return p.String() }

func New(config Config) (*Provider, error) {
	deploymentURL := strings.TrimRight(os.Getenv("GOOGLE_MAPS_BASE_URL"), "/")
	config.BaseURL = strings.TrimRight(config.BaseURL, "/")
	if config.BaseURL == "" {
		config.BaseURL = deploymentURL
	}
	if config.BaseURL == "" {
		config.BaseURL = officialAPI
	}
	if config.APIKey == "" && config.Client == nil && (config.BaseURL == deploymentURL || config.BaseURL == officialAPI) {
		config.APIKey = os.Getenv("GOOGLE_MAPS_API_KEY")
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	transport, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{config.APIKey, config.Language, config.Region, transport, config.Clock}, nil
}

type response struct {
	Status  string
	Results []struct {
		FormattedAddress string `json:"formatted_address"`
		PlaceID          string `json:"place_id"`
		Components       []struct {
			Long  string `json:"long_name"`
			Short string `json:"short_name"`
			Types []string
		} `json:"address_components"`
		Geometry struct {
			Location geolocation.Coordinates
			Bounds   *geolocation.Bounds
			Viewport *geolocation.Bounds
		}
	}
	Predictions []struct {
		PlaceID     string `json:"place_id"`
		Description string
		Formatting  struct {
			Main      string `json:"main_text"`
			Secondary string `json:"secondary_text"`
		} `json:"structured_formatting"`
	}
	geolocation.Timezone
}

func (p *Provider) fetch(ctx context.Context, endpoint string, parameters url.Values) (response, error) {
	if p.key == "" {
		return response{}, geolocation.ErrMissingKey
	}
	parameters.Set("key", p.key)
	if !parameters.Has("language") && p.language != "" {
		parameters.Set("language", p.language)
	}
	if p.region != "" {
		parameters.Set("region", p.region)
	}
	data, _, err := vendorwire.Read[response](ctx, p.transport, endpoint, parameters, nil, geolocation.ErrUpstream, geolocation.ErrRateLimit)
	if err != nil {
		return response{}, err
	}
	switch data.Status {
	case "OK", "ZERO_RESULTS":
		return data, nil
	case "OVER_QUERY_LIMIT", "OVER_DAILY_LIMIT":
		return response{}, geolocation.ErrRateLimit
	case "REQUEST_DENIED":
		return response{}, errors.Join(geolocation.ErrUpstream, ErrRequestDenied)
	default:
		return response{}, geolocation.ErrUpstream
	}
}

func (p *Provider) Geocode(ctx context.Context, address string) ([]geolocation.Result, error) {
	if err := geowire.Query(address); err != nil {
		return nil, err
	}
	return p.geocode(ctx, url.Values{"address": {address}})
}

func (p *Provider) ReverseGeocode(ctx context.Context, point geolocation.Coordinates) ([]geolocation.Result, error) {
	if !geowire.Valid(point) {
		return nil, geolocation.ErrCoordinates
	}
	return p.geocode(ctx, url.Values{"latlng": {geowire.String(point, false)}})
}

func (p *Provider) geocode(ctx context.Context, parameters url.Values) ([]geolocation.Result, error) {
	data, err := p.fetch(ctx, "/maps/api/geocode/json", parameters)
	if err != nil {
		return nil, err
	}
	results := make([]geolocation.Result, 0, len(data.Results))
	for _, row := range data.Results {
		bound := row.Geometry.Bounds
		if bound == nil {
			bound = row.Geometry.Viewport
		}
		field := func(kind string, abbreviation bool) string {
			for _, value := range row.Components {
				if slices.Contains(value.Types, kind) {
					if abbreviation {
						return value.Short
					}
					return value.Long
				}
			}
			return ""
		}
		city := field("locality", false)
		if city == "" {
			city = field("sublocality_level_1", false)
		}
		results = append(results, geolocation.Result{Coordinates: row.Geometry.Location, FormattedAddress: row.FormattedAddress, PlaceID: row.PlaceID, Bounds: bound,
			Components: geolocation.Address{StreetNumber: field("street_number", false), Street: field("route", false), City: city,
				State: field("administrative_area_level_1", false), StateCode: field("administrative_area_level_1", true),
				Country: field("country", false), CountryCode: field("country", true), PostalCode: field("postal_code", false),
				County: field("administrative_area_level_2", false), Neighborhood: field("neighborhood", false)},
		})
	}
	return results, nil
}

func (*Provider) Distance(from, to geolocation.Coordinates, unit geolocation.DistanceUnit) (float64, error) {
	return geowire.Distance(from, to, unit)
}

func (p *Provider) Autocomplete(ctx context.Context, term string, options geolocation.AutocompleteOptions) ([]geolocation.Suggestion, error) {
	if err := geowire.Query(term); err != nil {
		return nil, err
	}
	params := url.Values{"input": {term}}
	if options.Location != nil {
		if !geowire.Valid(*options.Location) {
			return nil, geolocation.ErrCoordinates
		}
		params.Set("location", geowire.String(*options.Location, false))
	}
	if options.RadiusMetres > 0 {
		params.Set("radius", strconv.Itoa(options.RadiusMetres))
	}
	if len(options.Countries) > 0 {
		params.Set("components", "country:"+strings.Join(options.Countries, "|country:"))
	}
	if options.Language != "" {
		params.Set("language", options.Language)
	}
	if options.SessionToken != "" {
		params.Set("sessiontoken", options.SessionToken)
	}
	data, err := p.fetch(ctx, "/maps/api/place/autocomplete/json", params)
	if err != nil {
		return nil, err
	}
	rows := data.Predictions
	if options.Limit > 0 {
		rows = rows[:min(options.Limit, len(rows))]
	}
	result := make([]geolocation.Suggestion, 0, len(rows))
	for _, row := range rows {
		result = append(result, geolocation.Suggestion{PlaceID: row.PlaceID, MainText: row.Formatting.Main, SecondaryText: row.Formatting.Secondary, Description: row.Description})
	}
	return result, nil
}

func (p *Provider) Timezone(ctx context.Context, point geolocation.Coordinates) (geolocation.Timezone, error) {
	if !geowire.Valid(point) {
		return geolocation.Timezone{}, geolocation.ErrCoordinates
	}
	if p.clock == nil {
		return geolocation.Timezone{}, geolocation.ErrMissingKey
	}
	data, err := p.fetch(ctx, "/maps/api/timezone/json", url.Values{
		"location": {geowire.String(point, false)}, "timestamp": {strconv.FormatInt(p.clock().Unix(), 10)},
	})
	if err != nil {
		return geolocation.Timezone{}, err
	}
	if data.Status != "OK" || data.Timezone.ID == "" {
		return geolocation.Timezone{}, geolocation.ErrUpstream
	}
	return data.Timezone, nil
}
