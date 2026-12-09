// Package amadeus implements Amadeus flight searches and offer repricing.
package amadeus

import (
	"container/list"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/flights"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/amadeuswire"
)

const UnknownOffer = "UNKNOWN_OFFER"

type ServiceError = amadeuswire.Error

type Config struct {
	ClientID       string `json:"-"`
	ClientSecret   string `json:"-"`
	BaseURL        string `json:"-"`
	UseProduction  *bool
	Timeout        time.Duration
	Client         httpclient.Client `json:"-"`
	OfferCacheSize int
	OfferTTL       time.Duration
}

func (Config) String() string     { return "Amadeus flight provider configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the shared Amadeus credentials used by this bond.
func SecretDefinitions() []secrets.Definition { return amadeuswire.SecretDefinitions() }

type Provider struct {
	client   *amadeuswire.Client
	capacity int
	ttl      time.Duration
	mu       sync.Mutex
	byID     map[flights.OfferID]*list.Element
	offers   list.List
	bytes    int
}

type cachedOffer struct {
	id      flights.OfferID
	raw     json.RawMessage
	expires time.Time
}

var _ flights.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.OfferCacheSize == 0 {
		config.OfferCacheSize = 1000
	}
	if config.OfferTTL == 0 {
		config.OfferTTL = 30 * time.Minute
	}
	if config.OfferCacheSize < 1 || config.OfferCacheSize > 10_000 || config.OfferTTL <= 0 {
		return nil, errors.New("amadeus flights: invalid offer cache size or lifetime")
	}
	client, err := amadeuswire.New(amadeuswire.Config{ClientID: config.ClientID, ClientSecret: config.ClientSecret,
		BaseURL: config.BaseURL, UseProduction: config.UseProduction, Timeout: config.Timeout, Client: config.Client})
	if err != nil {
		return nil, err
	}
	return &Provider{client: client, capacity: config.OfferCacheSize, ttl: config.OfferTTL, byID: make(map[flights.OfferID]*list.Element)}, nil
}

func (*Provider) Name() string { return "amadeus" }

var airportCode = regexp.MustCompile(`^[A-Z]{3}$`)

func (p *Provider) SearchFlights(ctx context.Context, options flights.SearchOptions) ([]flights.Offer, error) {
	query, err := searchQuery(options)
	if err != nil {
		return nil, err
	}
	if p.capacity < 250 {
		limit, _ := strconv.Atoi(query.Get("max"))
		if limit == 0 || limit > p.capacity {
			query.Set("max", strconv.Itoa(p.capacity))
		}
	}
	type searchResult struct {
		Data []json.RawMessage `json:"data"`
	}
	response, err := amadeuswire.Request[searchResult](ctx, p.client, http.MethodGet, "/v2/shopping/flight-offers", query, nil)
	if err != nil {
		return nil, err
	}
	if response.Data == nil || len(response.Data) > 250 {
		return nil, invalidResponse()
	}
	response.Data = response.Data[:min(len(response.Data), p.capacity)]
	offers := make([]flights.Offer, len(response.Data))
	for i, raw := range response.Data {
		// Amadeus ids can repeat between search results. Keep each cached payload addressable.
		id := flights.OfferID("amadeus-" + strings.ToLower(rand.Text()))
		offer, err := decodeOffer(raw, id)
		if err != nil {
			return nil, err
		}
		offers[i] = offer.Offer
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	expires := time.Now().Add(p.ttl)
	for i, offer := range offers {
		raw := response.Data[i]
		p.byID[offer.ID] = p.offers.PushFront(cachedOffer{offer.ID, raw, expires})
		p.bytes += len(raw)
		for p.offers.Len() > p.capacity || p.bytes > 32<<20 {
			p.remove(p.offers.Back())
		}
	}
	return offers, nil
}

// DecodeSearchOffer normalizes an Amadeus search row without allocating a repricing cache entry.
func DecodeSearchOffer(raw json.RawMessage) (flights.Offer, error) {
	value, err := decodeOffer(raw, "")
	return value.Offer, err
}

func decodeOffer(raw json.RawMessage, id flights.OfferID) (flights.OfferDetail, error) {
	var value wireOffer
	if len(raw) > 256<<10 || json.Unmarshal(raw, &value) != nil || value.ID == "" {
		return flights.OfferDetail{}, invalidResponse()
	}
	if id == "" {
		id = flights.OfferID(value.ID)
	}
	return normalize(value, id)
}

func searchQuery(options flights.SearchOptions) (url.Values, error) {
	origin, destination := strings.ToUpper(string(options.Origin)), strings.ToUpper(string(options.Destination))
	if !airportCode.MatchString(origin) || !airportCode.MatchString(destination) || origin == destination || !validDate(options.DepartureDate) ||
		options.ReturnDate != "" && (!validDate(options.ReturnDate) || options.ReturnDate < options.DepartureDate) {
		return nil, errors.New("amadeus flights: invalid airport or travel dates")
	}
	if options.Adults == 0 {
		options.Adults = 1
	}
	if options.Adults < 1 || options.Adults > 9 || options.Children < 0 || options.Children > 9-options.Adults || options.Infants < 0 ||
		options.Infants > options.Adults || options.MaxResults < 0 {
		return nil, errors.New("amadeus flights: invalid passenger count or offer limit")
	}
	cabin := "ECONOMY"
	if options.Cabin != "" {
		cabin = cabinToWire[options.Cabin]
		if cabin == "" {
			return nil, errors.New("amadeus flights: invalid cabin class")
		}
	}
	query := url.Values{"originLocationCode": {origin}, "destinationLocationCode": {destination}, "departureDate": {string(options.DepartureDate)},
		"adults": {strconv.Itoa(options.Adults)}, "travelClass": {cabin}, "nonStop": {"false"}}
	if options.ReturnDate != "" {
		query.Set("returnDate", string(options.ReturnDate))
	}
	for key, value := range map[string]int{"children": options.Children, "infants": options.Infants, "max": min(options.MaxResults, 250)} {
		if value > 0 {
			query.Set(key, strconv.Itoa(value))
		}
	}
	return query, nil
}

func validDate(date flights.ISODate) bool {
	_, err := time.Parse(time.DateOnly, string(date))
	return err == nil
}

func (p *Provider) remove(element *list.Element) {
	entry := p.offers.Remove(element).(cachedOffer)
	p.bytes -= len(entry.raw)
	delete(p.byID, entry.id)
}

func (p *Provider) cached(id flights.OfferID) (json.RawMessage, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	entry := p.byID[id]
	if entry == nil {
		return nil, false
	}
	cached := entry.Value.(cachedOffer)
	if !time.Now().Before(cached.expires) {
		p.remove(entry)
		return nil, false
	}
	p.offers.MoveToFront(entry)
	return cached.raw, true
}

type pricingData struct {
	Type         string            `json:"type"`
	FlightOffers []json.RawMessage `json:"flightOffers"`
}

type pricingResponse struct {
	Data struct {
		FlightOffers []wireOffer `json:"flightOffers"`
	} `json:"data"`
}

func (p *Provider) GetOffer(ctx context.Context, id flights.OfferID) (flights.OfferDetail, error) {
	raw, found := p.cached(id)
	if !found {
		return flights.OfferDetail{}, &ServiceError{Code: UnknownOffer}
	}
	body := struct {
		Data pricingData `json:"data"`
	}{pricingData{"flight-offers-pricing", []json.RawMessage{raw}}}
	result, err := amadeuswire.Request[pricingResponse](ctx, p.client, http.MethodPost, "/v1/shopping/flight-offers/pricing", nil, body)
	if err != nil {
		return flights.OfferDetail{}, err
	}
	if len(result.Data.FlightOffers) != 1 {
		return flights.OfferDetail{}, invalidResponse()
	}
	return normalize(result.Data.FlightOffers[0], id)
}

func (p *Provider) PriceOffer(ctx context.Context, id flights.OfferID) (flights.Pricing, error) {
	detail, err := p.GetOffer(ctx, id)
	if err != nil {
		return flights.Pricing{}, err
	}
	return flights.Pricing{OfferID: id, Price: detail.Price, Currency: detail.Currency,
		TravelerPricings: detail.TravelerPricings, PricedAt: time.Now().UTC()}, nil
}

func invalidResponse() error {
	return &ServiceError{Code: amadeuswire.UpstreamError, Status: http.StatusBadGateway}
}
