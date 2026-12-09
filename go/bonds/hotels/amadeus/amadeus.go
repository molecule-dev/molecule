// Package amadeus provides Amadeus hotel inventory and current rates.
package amadeus

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/hotels"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/amadeuswire"
)

const BookingNotSupported = "BOOKING_NOT_SUPPORTED"

type Config = amadeuswire.Config
type ServiceError = amadeuswire.Error

type Provider struct{ client *amadeuswire.Client }

// SecretDefinitions describes the shared Amadeus credentials used by this bond.
func SecretDefinitions() []secrets.Definition { return amadeuswire.SecretDefinitions() }

var _ hotels.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	client, err := amadeuswire.New(config)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "amadeus" }

var cityCode = regexp.MustCompile(`^[A-Z]{3}$`)
var hotelID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func (p *Provider) SearchHotels(ctx context.Context, input hotels.SearchCriteria) ([]hotels.SearchResult, error) {
	criteria := hotels.OfferCriteria{CheckInDate: input.CheckInDate, CheckOutDate: input.CheckOutDate, Adults: input.Adults}
	if !validStay(criteria) || input.Rooms < 0 || input.Rooms > 9 || len(input.Ratings) > 5 {
		return nil, invalidCriteria()
	}
	path := "/v1/reference-data/locations/hotels/by-city"
	params := make(url.Values)
	if input.Location != nil {
		point := input.Location
		if !inRange(point.Lat, -90, 90) || !inRange(point.Lon, -180, 180) || point.Radius != nil && !inRange(*point.Radius, 0.1, 300) {
			return nil, invalidCriteria()
		}
		path = "/v1/reference-data/locations/hotels/by-geocode"
		params.Set("latitude", strconv.FormatFloat(point.Lat, 'f', -1, 64))
		params.Set("longitude", strconv.FormatFloat(point.Lon, 'f', -1, 64))
		if point.Radius != nil {
			params.Set("radius", strconv.FormatFloat(*point.Radius, 'f', -1, 64))
		}
	} else {
		code := strings.ToUpper(string(input.CityCode))
		if !cityCode.MatchString(code) {
			return nil, invalidCriteria()
		}
		params.Set("cityCode", code)
	}
	ratings := make([]string, 0, len(input.Ratings))
	for _, rating := range input.Ratings {
		if rating < 1 || rating > 5 {
			return nil, invalidCriteria()
		}
		ratings = append(ratings, strconv.Itoa(rating))
	}
	if len(ratings) > 0 {
		params.Set("ratings", strings.Join(ratings, ","))
	}
	response, err := amadeuswire.Request[locationsResponse](ctx, p.client, http.MethodGet, path, params, nil)
	if err != nil {
		return nil, err
	}
	results := make([]hotels.SearchResult, 0, len(response.Data))
	ids := make([]string, 0, len(response.Data))
	byID := make(map[string]int, len(response.Data))
	for _, location := range response.Data {
		if !hotelID.MatchString(location.ID) {
			continue
		}
		if _, exists := byID[location.ID]; exists {
			continue
		}
		byID[location.ID] = len(results)
		ids = append(ids, location.ID)
		results = append(results, location.result())
	}
	for start := 0; start < len(ids); start += 20 {
		end := min(start+20, len(ids))
		offers, err := p.offers(ctx, ids[start:end], criteria, max(1, input.Rooms))
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		for _, hit := range offers.Data {
			index, exists := byID[hit.Hotel.ID]
			if !exists {
				continue
			}
			for _, raw := range hit.Offers {
				offer, ok := raw.result(hotels.HotelID(hit.Hotel.ID))
				if !ok {
					continue
				}
				lowest := results[index].FromPrice
				if lowest == nil || lowest.Currency == offer.Price.Currency && offer.Price.Total < lowest.Total {
					results[index].FromPrice = &offer.Price
				}
			}
		}
	}
	return results, nil
}

func (p *Provider) GetHotelOffers(ctx context.Context, id hotels.HotelID, criteria hotels.OfferCriteria) ([]hotels.Offer, error) {
	if !validStay(criteria) || !hotelID.MatchString(string(id)) {
		return nil, invalidCriteria()
	}
	response, err := p.offers(ctx, []string{string(id)}, criteria, 0)
	if err != nil {
		return nil, err
	}
	results := make([]hotels.Offer, 0)
	for _, hit := range response.Data {
		if hit.Hotel.ID != "" && hotels.HotelID(hit.Hotel.ID) != id {
			continue
		}
		for _, raw := range hit.Offers {
			if offer, ok := raw.result(id); ok {
				results = append(results, offer)
			}
		}
	}
	return results, nil
}

func (*Provider) BookHotel(context.Context, hotels.OfferID, hotels.GuestInfo) (hotels.Booking, error) {
	return hotels.Booking{}, &ServiceError{Code: BookingNotSupported}
}

func (p *Provider) offers(ctx context.Context, ids []string, criteria hotels.OfferCriteria, rooms int) (offersResponse, error) {
	values := url.Values{"hotelIds": {strings.Join(ids, ",")}, "checkInDate": {string(criteria.CheckInDate)}, "checkOutDate": {string(criteria.CheckOutDate)},
		"adults": {strconv.Itoa(max(1, criteria.Adults))}}
	if rooms > 0 {
		values.Set("roomQuantity", strconv.Itoa(rooms))
	}
	return amadeuswire.Request[offersResponse](ctx, p.client, http.MethodGet, "/v3/shopping/hotel-offers", values, nil)
}

func validStay(criteria hotels.OfferCriteria) bool {
	if criteria.Adults < 0 || criteria.Adults > 9 || criteria.CheckOutDate <= criteria.CheckInDate {
		return false
	}
	_, checkIn := time.Parse(time.DateOnly, string(criteria.CheckInDate))
	_, checkOut := time.Parse(time.DateOnly, string(criteria.CheckOutDate))
	return checkIn == nil && checkOut == nil
}

func invalidCriteria() error {
	return &ServiceError{Code: amadeuswire.UpstreamError, Status: http.StatusBadRequest}
}

func inRange(value, low, high float64) bool { return value >= low && value <= high }
