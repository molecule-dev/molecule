// Package mapbox implements Mapbox Geocoding v6 and Search Box suggestions.
package mapbox

import (
	"context"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/geolocation"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/geowire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	AccessToken                string `json:"-"`
	BaseURL, Language, Country string
	Timeout                    time.Duration
	Client                     httpclient.Client `json:"-"`
}

type Provider struct {
	key, language, country string
	transport              vendorwire.Transport
	environmentKey         bool
}

const defaultBaseURL = "https://api.mapbox.com"

var _ geolocation.Autocompleter = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	configured := strings.TrimRight(os.Getenv("MAPBOX_BASE_URL"), "/")
	if config.BaseURL == "" {
		config.BaseURL = configured
	}
	if config.BaseURL == "" {
		config.BaseURL = defaultBaseURL
	}
	base := strings.TrimRight(config.BaseURL, "/")
	transport, err := vendorwire.NewWithoutRedirects(base, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{key: config.AccessToken, language: config.Language, country: config.Country, transport: transport,
		environmentKey: base == defaultBaseURL || base == configured}, nil
}

func (Config) String() string        { return "Mapbox geolocation configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Mapbox geolocation provider" }
func (p *Provider) GoString() string { return p.String() }

type properties struct {
	Name           string
	PlaceFormatted *string `json:"place_formatted"`
	FullAddress    *string `json:"full_address"`
	MapboxID       string  `json:"mapbox_id"`
}

type response struct {
	Features []struct {
		Properties struct {
			properties
			Context struct {
				Street                                  struct{ Name *string }
				Neighborhood, Postcode, Place, District struct{ Name string }
				Region                                  struct {
					Name string
					Code string `json:"region_code"`
				}
				Country struct {
					Name string
					Code string `json:"country_code"`
				}
				Address struct {
					Name          *string
					StreetNumber  *string `json:"street_number"`
					AddressNumber *string `json:"address_number"`
				}
			}
		}
		Geometry struct{ Coordinates []*float64 }
		Bounds   []*float64 `json:"bbox"`
	}
	Suggestions []properties
}

func (p *Provider) fetch(ctx context.Context, path string, parameters url.Values) (response, error) {
	if err := ctx.Err(); err != nil {
		return response{}, err
	}
	key := p.key
	if key == "" && p.environmentKey {
		key = os.Getenv("MAPBOX_ACCESS_TOKEN")
	}
	if key == "" {
		return response{}, geolocation.ErrMissingKey
	}
	parameters.Set("access_token", key)
	data, _, err := vendorwire.Read[response](ctx, p.transport, path, parameters, nil, geolocation.ErrUpstream, geolocation.ErrRateLimit)
	return data, err
}

func (p *Provider) Geocode(ctx context.Context, address string) ([]geolocation.Result, error) {
	if err := geowire.Query(address); err != nil {
		return nil, err
	}
	params := url.Values{"q": {address}}
	if p.country != "" {
		params.Set("country", p.country)
	}
	if p.language != "" {
		params.Set("language", p.language)
	}
	return p.geocode(ctx, "/search/geocode/v6/forward", params)
}

func (p *Provider) ReverseGeocode(ctx context.Context, point geolocation.Coordinates) ([]geolocation.Result, error) {
	if !geowire.Valid(point) {
		return nil, geolocation.ErrCoordinates
	}
	params := url.Values{
		"longitude": {strconv.FormatFloat(point.Lng, 'f', -1, 64)}, "latitude": {strconv.FormatFloat(point.Lat, 'f', -1, 64)},
	}
	if p.language != "" {
		params.Set("language", p.language)
	}
	return p.geocode(ctx, "/search/geocode/v6/reverse", params)
}

func (p *Provider) geocode(ctx context.Context, path string, parameters url.Values) ([]geolocation.Result, error) {
	data, err := p.fetch(ctx, path, parameters)
	if err != nil {
		return nil, err
	}
	result := make([]geolocation.Result, 0, len(data.Features))
	for _, row := range data.Features {
		point, valid := coordinate(row.Geometry.Coordinates)
		if !valid {
			continue
		}
		property, components := row.Properties, row.Properties.Context
		item := geolocation.Result{Coordinates: point, PlaceID: property.MapboxID,
			FormattedAddress: first(property.FullAddress, property.PlaceFormatted, &property.Name),
			Components: geolocation.Address{
				StreetNumber: first(components.Address.AddressNumber, components.Address.StreetNumber),
				Street:       first(components.Street.Name, components.Address.Name), City: components.Place.Name,
				State: components.Region.Name, StateCode: components.Region.Code, Country: components.Country.Name,
				CountryCode: strings.ToUpper(components.Country.Code), PostalCode: components.Postcode.Name,
				County: components.District.Name, Neighborhood: components.Neighborhood.Name,
			},
		}
		if len(row.Bounds) >= 4 {
			ne, neValid := coordinate(row.Bounds[2:])
			sw, swValid := coordinate(row.Bounds[:2])
			if neValid && swValid && sw.Lat <= ne.Lat {
				item.Bounds = &geolocation.Bounds{Northeast: ne, Southwest: sw}
			}
		}
		result = append(result, item)
	}
	return result, nil
}

func (*Provider) Distance(from, to geolocation.Coordinates, unit geolocation.DistanceUnit) (float64, error) {
	return geowire.Distance(from, to, unit)
}

func (p *Provider) Autocomplete(ctx context.Context, term string, options geolocation.AutocompleteOptions) ([]geolocation.Suggestion, error) {
	if err := geowire.Query(term); err != nil {
		return nil, err
	}
	params := url.Values{"q": {term}}
	if options.Location != nil {
		if !geowire.Valid(*options.Location) {
			return nil, geolocation.ErrCoordinates
		}
		params.Set("proximity", geowire.String(*options.Location, true))
	}
	if options.Limit != 0 || options.LimitSet {
		params.Set("limit", strconv.Itoa(min(10, options.Limit)))
	}
	language := options.Language
	if language == "" && !options.LanguageSet {
		language = p.language
	}
	if language != "" {
		params.Set("language", language)
	}
	if options.SessionToken != "" {
		params.Set("session_token", options.SessionToken)
	}
	if len(options.Countries) > 0 {
		params.Set("country", strings.Join(options.Countries, ","))
	} else if p.country != "" {
		params.Set("country", p.country)
	}
	data, err := p.fetch(ctx, "/search/searchbox/v1/suggest", params)
	if err != nil {
		return nil, err
	}
	result := make([]geolocation.Suggestion, 0, len(data.Suggestions))
	for _, row := range data.Suggestions {
		result = append(result, geolocation.Suggestion{PlaceID: row.MapboxID, MainText: row.Name,
			SecondaryText: first(row.PlaceFormatted, row.FullAddress), Description: first(row.FullAddress, row.PlaceFormatted, &row.Name)})
	}
	return result, nil
}

func coordinate(values []*float64) (geolocation.Coordinates, bool) {
	if len(values) < 2 || values[0] == nil || values[1] == nil {
		return geolocation.Coordinates{}, false
	}
	point := geolocation.Coordinates{Lat: *values[1], Lng: *values[0]}
	return point, geowire.Valid(point)
}

func first(values ...*string) string {
	for _, value := range values {
		if value != nil {
			return *value
		}
	}
	return ""
}
