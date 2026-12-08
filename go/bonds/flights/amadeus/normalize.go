package amadeus

import (
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/flights"
)

type wirePrice struct {
	Total      string  `json:"total"`
	GrandTotal *string `json:"grandTotal"`
	Currency   string  `json:"currency"`
}

type wireEndpoint struct {
	Airport  string  `json:"iataCode"`
	At       string  `json:"at"`
	Terminal *string `json:"terminal"`
}

type wireSegment struct {
	Departure wireEndpoint `json:"departure"`
	Arrival   wireEndpoint `json:"arrival"`
	Carrier   string       `json:"carrierCode"`
	Number    string       `json:"number"`
	Aircraft  *struct {
		Code *string `json:"code"`
	} `json:"aircraft"`
	Duration *flights.ISODuration `json:"duration"`
}

type wireItinerary struct {
	Duration string        `json:"duration"`
	Segments []wireSegment `json:"segments"`
}

type wireTraveler struct {
	ID    string    `json:"travelerId"`
	Type  string    `json:"travelerType"`
	Price wirePrice `json:"price"`
	Fares []struct {
		Cabin string `json:"cabin"`
	} `json:"fareDetailsBySegment"`
}

type wireOffer struct {
	ID          string          `json:"id"`
	Itineraries []wireItinerary `json:"itineraries"`
	Price       wirePrice       `json:"price"`
	Travelers   []wireTraveler  `json:"travelerPricings"`
}

var cabinToWire = map[flights.CabinClass]string{flights.Economy: "ECONOMY", flights.PremiumEconomy: "PREMIUM_ECONOMY", flights.Business: "BUSINESS", flights.First: "FIRST"}
var cabinFromWire = map[string]flights.CabinClass{"ECONOMY": flights.Economy, "PREMIUM_ECONOMY": flights.PremiumEconomy, "BUSINESS": flights.Business, "FIRST": flights.First}
var typeFromWire = map[string]flights.TravelerType{"ADULT": flights.Adult, "CHILD": flights.Child, "HELD_INFANT": flights.HeldInfant, "SEATED_INFANT": flights.SeatedInfant}

var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)
var duration = regexp.MustCompile(`^PT(?:(\d{1,4})H)?(?:(\d{1,4})M)?$`)

func normalize(raw wireOffer, id flights.OfferID) (flights.OfferDetail, error) {
	price := raw.Price.Total
	if raw.Price.GrandTotal != nil {
		price = *raw.Price.GrandTotal
	}
	total, ok := amount(price)
	if !ok || !currencyCode.MatchString(raw.Price.Currency) || len(raw.Itineraries) == 0 || len(raw.Itineraries) > 20 || len(raw.Travelers) > 30 {
		return flights.OfferDetail{}, invalidResponse()
	}
	offer := flights.Offer{ID: id, Price: total, Currency: flights.CurrencyCode(raw.Price.Currency), Segments: make([]flights.Segment, 0)}
	minutes := 0
	for _, itinerary := range raw.Itineraries {
		if match := duration.FindStringSubmatch(itinerary.Duration); match != nil {
			hours, _ := strconv.Atoi(match[1])
			mins, _ := strconv.Atoi(match[2])
			minutes += hours*60 + mins
		}
		for _, segment := range itinerary.Segments {
			if len(offer.Segments) >= 100 || !airportCode.MatchString(segment.Departure.Airport) || !airportCode.MatchString(segment.Arrival.Airport) ||
				segment.Departure.At == "" || segment.Arrival.At == "" || segment.Carrier == "" || segment.Number == "" {
				return flights.OfferDetail{}, invalidResponse()
			}
			var aircraft *string
			if segment.Aircraft != nil {
				aircraft = segment.Aircraft.Code
			}
			offer.Segments = append(offer.Segments, flights.Segment{Departure: endpoint(segment.Departure), Arrival: endpoint(segment.Arrival),
				Carrier: flights.CarrierCode(segment.Carrier), FlightNumber: segment.Number, Aircraft: aircraft, Duration: segment.Duration})
		}
	}
	if len(offer.Segments) == 0 {
		return flights.OfferDetail{}, invalidResponse()
	}
	offer.Duration = formatDuration(minutes)
	var travelers []flights.TravelerPricing
	if raw.Travelers != nil {
		travelers = make([]flights.TravelerPricing, len(raw.Travelers))
	}
	for i, row := range raw.Travelers {
		if row.ID == "" {
			return flights.OfferDetail{}, invalidResponse()
		}
		kind := typeFromWire[row.Type]
		if kind == "" {
			kind = flights.Adult
		}
		var value float64
		if row.Price.Total != "" {
			var ok bool
			value, ok = amount(row.Price.Total)
			if !ok {
				return flights.OfferDetail{}, invalidResponse()
			}
		}
		travelers[i] = flights.TravelerPricing{TravelerID: row.ID, TravelerType: kind, Price: value, Cabin: travelerCabin(row)}
	}
	return flights.OfferDetail{Offer: offer, TravelerPricings: travelers}, nil
}

func endpoint(raw wireEndpoint) flights.Endpoint {
	return flights.Endpoint{Airport: flights.AirportCode(raw.Airport), At: flights.ISODateTime(raw.At), Terminal: raw.Terminal}
}

func amount(raw string) (float64, bool) {
	value, err := strconv.ParseFloat(raw, 64)
	return value, err == nil && !math.IsNaN(value) && !math.IsInf(value, 0) && value >= 0
}

func formatDuration(minutes int) flights.ISODuration {
	var value strings.Builder
	value.WriteString("PT")
	if hours := minutes / 60; hours > 0 {
		value.WriteString(strconv.Itoa(hours))
		value.WriteByte('H')
	}
	if mins := minutes % 60; mins > 0 || minutes == 0 {
		value.WriteString(strconv.Itoa(mins))
		value.WriteByte('M')
	}
	return flights.ISODuration(value.String())
}

func travelerCabin(row wireTraveler) *flights.CabinClass {
	if len(row.Fares) == 0 {
		return nil
	}
	first := row.Fares[0].Cabin
	for _, fare := range row.Fares[1:] {
		if fare.Cabin != first {
			return nil
		}
	}
	cabin := cabinFromWire[first]
	if cabin == "" {
		return nil
	}
	return &cabin
}
