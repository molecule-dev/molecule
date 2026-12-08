package amadeus

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/hotels"
	"github.com/molecule-dev/molecule/go/internal/amadeuswire"
)

type NamedOffer struct {
	hotels.Offer
	HotelName string
	Rating    *float64
}

// CityOffers combines reference and price data for trip aggregators using the same OAuth session.
func CityOffers(ctx context.Context, client *amadeuswire.Client, city hotels.CityCode, criteria hotels.OfferCriteria, limit int) ([]NamedOffer, error) {
	code := strings.ToUpper(string(city))
	if !cityCode.MatchString(code) || !validStay(criteria) || limit < 1 || limit > 250 {
		return nil, invalidCriteria()
	}
	response, err := amadeuswire.Request[locationsResponse](ctx, client, http.MethodGet,
		"/v1/reference-data/locations/hotels/by-city", url.Values{"cityCode": {code}}, nil)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, min(limit, len(response.Data)))
	locations := make(map[string]hotels.SearchResult, len(ids))
	for _, row := range response.Data {
		if !hotelID.MatchString(row.ID) {
			continue
		}
		if _, exists := locations[row.ID]; exists {
			continue
		}
		ids = append(ids, row.ID)
		locations[row.ID] = row.result()
		if len(ids) == limit {
			break
		}
	}
	result := make([]NamedOffer, 0)
	provider := Provider{client}
	for start := 0; start < len(ids) && len(result) < limit; start += 20 {
		end := min(start+20, len(ids))
		offers, err := provider.offers(ctx, ids[start:end], criteria, 0)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		for _, hit := range offers.Data {
			location, found := locations[hit.Hotel.ID]
			if !found {
				continue
			}
			name := hit.Hotel.Name
			if name == "" {
				name = location.Name
			}
			rating := location.Rating
			if value, ok := number(hit.Hotel.Rating); ok && inRange(value, 0, 5) {
				rating = &value
			}
			for _, raw := range hit.Offers {
				if offer, ok := raw.result(location.HotelID); ok {
					result = append(result, NamedOffer{Offer: offer, HotelName: name, Rating: rating})
					if len(result) == limit {
						return result, nil
					}
				}
			}
		}
	}
	return result, nil
}
