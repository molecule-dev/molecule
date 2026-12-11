// Package nominatim adapts the OpenStreetMap Nominatim endpoints.
package nominatim

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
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

const defaultBaseURL = "https://nominatim.openstreetmap.org"

type Config struct {
	BaseURL      string
	UserAgent    string
	Language     string
	CountryCodes []string
	Email        string
	Limit        int
	Timeout      time.Duration
	HTTP         httpclient.Client
}

type Provider struct {
	wire   vendorwire.Transport
	config Config
}

var _ geolocation.Autocompleter = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("NOMINATIM_BASE_URL")
	}
	if config.BaseURL == "" {
		config.BaseURL = defaultBaseURL
	}
	if config.UserAgent == "" {
		config.UserAgent = os.Getenv("NOMINATIM_USER_AGENT")
	}
	if config.UserAgent == "" {
		config.UserAgent = "molecule-app"
	}
	if config.Email == "" {
		config.Email = os.Getenv("NOMINATIM_EMAIL")
	}
	if strings.ContainsAny(config.UserAgent, "\x00\r\n") || config.Limit < 0 {
		return nil, errors.New("nominatim: invalid provider configuration")
	}
	if config.Limit == 0 {
		config.Limit = 10
	}
	config.CountryCodes = slices.Clone(config.CountryCodes)
	wire, err := vendorwire.New(config.BaseURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, config: config}, nil
}

type address struct {
	HouseNumber  string `json:"house_number"`
	Road         string `json:"road"`
	Suburb       string `json:"suburb"`
	Neighborhood string `json:"neighbourhood"`
	City         string `json:"city"`
	Town         string `json:"town"`
	Village      string `json:"village"`
	Municipality string `json:"municipality"`
	County       string `json:"county"`
	State        string `json:"state"`
	StateCode    string `json:"ISO3166-2-lvl4"`
	Country      string `json:"country"`
	CountryCode  string `json:"country_code"`
	Postcode     string `json:"postcode"`
}

type place struct {
	ID      json.Number `json:"place_id"`
	Lat     string      `json:"lat"`
	Lon     string      `json:"lon"`
	Display string      `json:"display_name"`
	Address address     `json:"address"`
	Box     []string    `json:"boundingbox"`
	Name    string      `json:"name"`
	Error   string      `json:"error"`
}

func first(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func coordinate(lat, lon string) (geolocation.Coordinates, bool) {
	y, latErr := strconv.ParseFloat(lat, 64)
	x, lonErr := strconv.ParseFloat(lon, 64)
	value := geolocation.Coordinates{Lat: y, Lng: x}
	return value, latErr == nil && lonErr == nil && geowire.Valid(value)
}

func (p place) normalized() (geolocation.Result, bool) {
	point, ok := coordinate(p.Lat, p.Lon)
	if !ok {
		return geolocation.Result{}, false
	}
	_, state, _ := strings.Cut(p.Address.StateCode, "-")
	out := geolocation.Result{
		Coordinates: point, FormattedAddress: p.Display, PlaceID: p.ID.String(),
		Components: geolocation.Address{
			StreetNumber: p.Address.HouseNumber, Street: p.Address.Road, City: first(p.Address.City, p.Address.Town, p.Address.Village, p.Address.Municipality),
			State: p.Address.State, StateCode: state, Country: p.Address.Country, CountryCode: strings.ToUpper(p.Address.CountryCode),
			PostalCode: p.Address.Postcode, County: p.Address.County, Neighborhood: first(p.Address.Neighborhood, p.Address.Suburb),
		},
	}
	if len(p.Box) == 4 {
		southwest, sw := coordinate(p.Box[0], p.Box[2])
		northeast, ne := coordinate(p.Box[1], p.Box[3])
		if sw && ne {
			out.Bounds = &geolocation.Bounds{Northeast: northeast, Southwest: southwest}
		}
	}
	return out, true
}

func (p *Provider) query() url.Values {
	values := url.Values{"format": {"jsonv2"}, "addressdetails": {"1"}}
	if p.config.Language != "" {
		values.Set("accept-language", p.config.Language)
	}
	if p.config.Email != "" {
		values.Set("email", p.config.Email)
	}
	return values
}

func (p *Provider) search(ctx context.Context, query string, values url.Values, countries []string, limit int) ([]place, error) {
	if err := geowire.Query(query); err != nil {
		return nil, err
	}
	if len(countries) > 0 {
		values.Set("countrycodes", strings.ToLower(strings.Join(countries, ",")))
	}
	values.Set("q", query)
	values.Set("limit", strconv.Itoa(limit))
	header := http.Header{"User-Agent": {p.config.UserAgent}}
	results, _, err := vendorwire.Read[[]place](ctx, p.wire, "/search", values, header, geolocation.ErrUpstream, geolocation.ErrRateLimit)
	return results, err
}

func (p *Provider) Geocode(ctx context.Context, query string) ([]geolocation.Result, error) {
	values, err := p.search(ctx, query, p.query(), p.config.CountryCodes, p.config.Limit)
	if err != nil {
		return nil, err
	}
	results := make([]geolocation.Result, 0, len(values))
	for _, value := range values {
		if result, ok := value.normalized(); ok {
			results = append(results, result)
		}
	}
	return results, nil
}

func (p *Provider) ReverseGeocode(ctx context.Context, point geolocation.Coordinates) ([]geolocation.Result, error) {
	if !geowire.Valid(point) {
		return nil, geolocation.ErrCoordinates
	}
	values := p.query()
	lat, lon, _ := strings.Cut(geowire.String(point, false), ",")
	values.Set("lat", lat)
	values.Set("lon", lon)
	header := http.Header{"User-Agent": {p.config.UserAgent}}
	item, _, err := vendorwire.Read[place](ctx, p.wire, "/reverse", values, header, geolocation.ErrUpstream, geolocation.ErrRateLimit)
	if err != nil {
		return nil, err
	}
	if result, ok := item.normalized(); ok && item.Error == "" {
		return []geolocation.Result{result}, nil
	}
	return []geolocation.Result{}, nil
}

func (*Provider) Distance(from, to geolocation.Coordinates, unit geolocation.DistanceUnit) (float64, error) {
	return geowire.Distance(from, to, unit)
}

func viewbox(point geolocation.Coordinates, radius int) string {
	latitude := float64(radius) / 111320
	longitude := float64(radius) / (111320 * math.Cos(point.Lat*math.Pi/180))
	left := geolocation.Coordinates{Lat: max(-90, point.Lat-latitude), Lng: max(-180, point.Lng-longitude)}
	right := geolocation.Coordinates{Lat: min(90, point.Lat+latitude), Lng: min(180, point.Lng+longitude)}
	return geowire.String(left, true) + "," + geowire.String(right, true)
}

func (p *Provider) Autocomplete(ctx context.Context, query string, options geolocation.AutocompleteOptions) ([]geolocation.Suggestion, error) {
	if options.Limit < 0 || options.RadiusMetres < 0 {
		return nil, geolocation.ErrQuery
	}
	parameters := p.query()
	if options.Language != "" {
		parameters.Set("accept-language", options.Language)
	}
	countries := options.Countries
	if len(countries) == 0 {
		countries = p.config.CountryCodes
	}
	limit := options.Limit
	if limit == 0 {
		limit = min(p.config.Limit, 10)
	}
	if options.Location != nil {
		if !geowire.Valid(*options.Location) {
			return nil, geolocation.ErrCoordinates
		}
		radius := options.RadiusMetres
		if radius == 0 {
			radius = 50000
		}
		parameters.Set("viewbox", viewbox(*options.Location, radius))
		parameters.Set("bounded", "0")
	}
	items, err := p.search(ctx, query, parameters, countries, limit)
	if err != nil {
		return nil, err
	}
	suggestions := make([]geolocation.Suggestion, 0, len(items))
	for _, item := range items {
		if place, ok := item.normalized(); ok {
			prefix, _, _ := strings.Cut(item.Display, ",")
			location := place.Components
			secondary := []string{location.City, first(location.State, location.StateCode), location.Country}
			secondary = slices.DeleteFunc(secondary, func(value string) bool { return value == "" })
			suggestions = append(suggestions, geolocation.Suggestion{
				PlaceID: place.PlaceID, MainText: first(item.Name, location.Street, prefix),
				SecondaryText: strings.Join(secondary, ", "), Description: item.Display, Location: &place.Coordinates,
			})
		}
	}
	return suggestions, nil
}
