// Package photon implements Photon OpenStreetMap search and reverse geocoding.
package photon

import (
	"context"
	"encoding/json"
	"math"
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

const defaultBaseURL = "https://photon.komoot.io"

type Config struct {
	BaseURL      string
	Language     string
	CountryCodes []string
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
		config.BaseURL = os.Getenv("PHOTON_BASE_URL")
	}
	if config.BaseURL == "" {
		config.BaseURL = defaultBaseURL
	}
	if config.Language == "" {
		config.Language = os.Getenv("PHOTON_LANG")
	}
	if config.Limit == 0 {
		config.Limit = 10
	}
	config.Limit = max(1, min(50, config.Limit))
	config.CountryCodes = slices.Clone(config.CountryCodes)
	wire, err := vendorwire.New(config.BaseURL, config.Timeout, config.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, config: config}, nil
}

type feature struct {
	Geometry struct {
		Coordinates []json.RawMessage `json:"coordinates"`
	} `json:"geometry"`
	Properties map[string]json.RawMessage `json:"properties"`
}

func asText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil && text != "" {
		return text
	}
	var options []json.RawMessage
	if json.Unmarshal(raw, &options) == nil {
		for _, option := range options {
			if json.Unmarshal(option, &text) == nil && text != "" && string(option) != "null" {
				return text
			}
		}
	}
	return ""
}

func asNumber(raw json.RawMessage) (float64, bool) {
	value, err := strconv.ParseFloat(string(raw), 64)
	if err != nil {
		value, err = strconv.ParseFloat(asText(raw), 64)
	}
	return value, err == nil && !math.IsNaN(value) && !math.IsInf(value, 0)
}

func join(values []string, separator string) string {
	return strings.Join(slices.DeleteFunc(values, func(value string) bool { return value == "" }), separator)
}

func (f feature) normalized() (geolocation.Result, bool) {
	if len(f.Geometry.Coordinates) < 2 {
		return geolocation.Result{}, false
	}
	x, validX := asNumber(f.Geometry.Coordinates[0])
	y, validY := asNumber(f.Geometry.Coordinates[1])
	point := geolocation.Coordinates{Lat: y, Lng: x}
	if !validX || !validY || !geowire.Valid(point) {
		return geolocation.Result{}, false
	}
	parts := f.Properties
	text := func(key string) string { return asText(parts[key]) }
	components := geolocation.Address{
		StreetNumber: text("housenumber"), Street: text("street"), City: text("city"), State: text("state"),
		Country: text("country"), CountryCode: strings.ToUpper(text("countrycode")), PostalCode: text("postcode"),
		County: text("county"), Neighborhood: text("district"),
	}
	name, street := text("name"), join([]string{components.StreetNumber, components.Street}, " ")
	if name == street {
		name = ""
	}
	result := geolocation.Result{Coordinates: point, Components: components,
		FormattedAddress: join([]string{name, street, components.City, components.State, components.Country}, ", ")}
	if typ := text("osm_type"); typ != "" {
		if id, ok := asNumber(parts["osm_id"]); ok {
			result.PlaceID = "photon:" + strings.ToLower(typ) + strconv.FormatFloat(id, 'f', -1, 64)
		}
	}
	var extent []json.RawMessage
	if json.Unmarshal(parts["extent"], &extent) == nil && len(extent) == 4 {
		west, w := asNumber(extent[0])
		north, n := asNumber(extent[1])
		east, e := asNumber(extent[2])
		south, s := asNumber(extent[3])
		sw := geolocation.Coordinates{Lat: south, Lng: west}
		ne := geolocation.Coordinates{Lat: north, Lng: east}
		if w && n && e && s && geowire.Valid(sw) && geowire.Valid(ne) {
			result.Bounds = &geolocation.Bounds{Northeast: ne, Southwest: sw}
		}
	}
	return result, true
}

func (p *Provider) query(language string) url.Values {
	params := make(url.Values)
	if language == "" {
		language = p.config.Language
	}
	if language != "" {
		params.Set("lang", language)
	}
	return params
}

func (p *Provider) fetch(ctx context.Context, path string, query url.Values, countries []string) ([]geolocation.Result, error) {
	data, _, err := vendorwire.Read[struct {
		Features []feature `json:"features"`
	}](ctx, p.wire, path, query, nil, geolocation.ErrUpstream, geolocation.ErrRateLimit)
	if err != nil {
		return nil, err
	}
	result := make([]geolocation.Result, 0, len(data.Features))
	for _, feature := range data.Features {
		if point, ok := feature.normalized(); ok && (len(countries) == 0 || slices.ContainsFunc(countries, func(country string) bool {
			return point.Components.CountryCode != "" && strings.EqualFold(country, point.Components.CountryCode)
		})) {
			result = append(result, point)
		}
	}
	return result, nil
}

func (p *Provider) Geocode(ctx context.Context, address string) ([]geolocation.Result, error) {
	if err := geowire.Query(address); err != nil {
		return nil, err
	}
	params := p.query("")
	params.Set("q", address)
	params.Set("limit", strconv.Itoa(p.config.Limit))
	return p.fetch(ctx, "/api", params, p.config.CountryCodes)
}

func addCoordinates(values url.Values, point geolocation.Coordinates) {
	lat, lon, _ := strings.Cut(geowire.String(point, false), ",")
	values.Set("lat", lat)
	values.Set("lon", lon)
}

func (p *Provider) ReverseGeocode(ctx context.Context, point geolocation.Coordinates) ([]geolocation.Result, error) {
	if !geowire.Valid(point) {
		return nil, geolocation.ErrCoordinates
	}
	params := p.query("")
	params.Set("limit", "1")
	addCoordinates(params, point)
	return p.fetch(ctx, "/reverse", params, nil)
}

func (*Provider) Distance(from, to geolocation.Coordinates, unit geolocation.DistanceUnit) (float64, error) {
	return geowire.Distance(from, to, unit)
}

func (p *Provider) Autocomplete(ctx context.Context, query string, options geolocation.AutocompleteOptions) ([]geolocation.Suggestion, error) {
	if err := geowire.Query(query); err != nil {
		return nil, err
	}
	limit := options.Limit
	if limit == 0 {
		limit = p.config.Limit
	}
	if limit < 0 || options.RadiusMetres < 0 {
		return nil, geolocation.ErrQuery
	}
	params := p.query(options.Language)
	params.Set("q", query)
	params.Set("limit", strconv.Itoa(min(50, limit)))
	if options.Location != nil {
		if !geowire.Valid(*options.Location) {
			return nil, geolocation.ErrCoordinates
		}
		addCoordinates(params, *options.Location)
		if options.RadiusMetres > 0 {
			zoom := int(math.Round(math.Log2(40075016 / float64(options.RadiusMetres))))
			params.Set("zoom", strconv.Itoa(max(1, min(16, zoom))))
		}
	}
	countries := options.Countries
	if countries == nil {
		countries = p.config.CountryCodes
	}
	results, err := p.fetch(ctx, "/api", params, countries)
	if err != nil {
		return nil, err
	}
	suggestions := make([]geolocation.Suggestion, 0, len(results))
	for _, item := range results {
		id := item.PlaceID
		if id == "" {
			id = "photon:" + geowire.String(item.Coordinates, false)
		}
		main := item.Components.Street
		if main == "" {
			main, _, _ = strings.Cut(item.FormattedAddress, ",")
		}
		state := item.Components.State
		if state == "" {
			state = item.Components.StateCode
		}
		suggestions = append(suggestions, geolocation.Suggestion{
			PlaceID: id, MainText: main, Description: item.FormattedAddress, Location: &item.Coordinates,
			SecondaryText: join([]string{item.Components.City, state, item.Components.Country}, ", "),
		})
	}
	return suggestions, nil
}
