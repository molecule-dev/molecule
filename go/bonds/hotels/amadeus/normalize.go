package amadeus

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/hotels"
)

type locationsResponse struct {
	Data []locationRow `json:"data"`
}

type locationRow struct {
	ID     string          `json:"hotelId"`
	Name   string          `json:"name"`
	City   hotels.CityCode `json:"iataCode"`
	Rating json.RawMessage `json:"rating"`
	Geo    *struct {
		Latitude  *float64 `json:"latitude"`
		Longitude *float64 `json:"longitude"`
	} `json:"geoCode"`
	Address *struct {
		CountryCode string   `json:"countryCode"`
		CityName    string   `json:"cityName"`
		Lines       []string `json:"lines"`
		PostalCode  string   `json:"postalCode"`
	} `json:"address"`
	Distance *struct {
		Value *float64 `json:"value"`
	} `json:"distance"`
}

func (row locationRow) result() hotels.SearchResult {
	value := hotels.SearchResult{HotelID: hotels.HotelID(row.ID), Name: row.Name, CityCode: row.City}
	if value.Name == "" {
		value.Name = row.ID
	}
	if rating, ok := number(row.Rating); ok && inRange(rating, 0, 5) {
		value.Rating = &rating
	}
	if row.Geo != nil {
		value.Latitude, value.Longitude = row.Geo.Latitude, row.Geo.Longitude
	}
	if row.Address != nil {
		var lines []string
		for _, line := range row.Address.Lines {
			if line != "" {
				lines = append(lines, line)
			}
		}
		address := hotels.Address{CountryCode: row.Address.CountryCode, CityName: row.Address.CityName,
			Line: strings.Join(lines, ", "), PostalCode: row.Address.PostalCode}
		if address != (hotels.Address{}) {
			value.Address = &address
		}
	}
	if row.Distance != nil {
		value.Distance = row.Distance.Value
	}
	return value
}

func number(raw json.RawMessage) (float64, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return 0, false
	}
	if raw[0] == '"' {
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			return 0, false
		}
		return amount(value)
	}
	return amount(string(raw))
}

func amount(raw string) (float64, bool) {
	value, err := strconv.ParseFloat(raw, 64)
	return value, err == nil && !math.IsNaN(value) && !math.IsInf(value, 0) && value >= 0
}

type offersResponse struct {
	Data []struct {
		Hotel struct {
			ID     string          `json:"hotelId"`
			Name   string          `json:"name"`
			Rating json.RawMessage `json:"rating"`
		} `json:"hotel"`
		Offers []offerRow `json:"offers"`
	} `json:"data"`
}

type cancellation struct {
	Nights *int   `json:"numberOfNights"`
	Amount string `json:"amount"`
	Type   string `json:"type"`
}

type offerRow struct {
	ID           hotels.OfferID `json:"id"`
	CheckInDate  hotels.ISODate `json:"checkInDate"`
	CheckOutDate hotels.ISODate `json:"checkOutDate"`
	RateCode     string         `json:"rateCode"`
	Price        struct {
		Total    string              `json:"total"`
		Currency hotels.CurrencyCode `json:"currency"`
	} `json:"price"`
	Room struct {
		Description struct {
			Text string `json:"text"`
		} `json:"description"`
	} `json:"room"`
	Guests struct {
		Adults *int `json:"adults"`
	} `json:"guests"`
	Policies struct {
		Cancellations *[]cancellation `json:"cancellations"`
	} `json:"policies"`
}

var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)

func (row offerRow) result(hotel hotels.HotelID) (hotels.Offer, bool) {
	total, ok := amount(row.Price.Total)
	if row.ID == "" || len(row.ID) > 512 || !ok || !currencyCode.MatchString(string(row.Price.Currency)) ||
		!validStay(hotels.OfferCriteria{CheckInDate: row.CheckInDate, CheckOutDate: row.CheckOutDate}) {
		return hotels.Offer{}, false
	}
	return hotels.Offer{OfferID: row.ID, HotelID: hotel, CheckInDate: row.CheckInDate, CheckOutDate: row.CheckOutDate,
		Price: hotels.Price{Total: total, Currency: row.Price.Currency}, RoomDescription: row.Room.Description.Text,
		Adults: row.Guests.Adults, RateCode: row.RateCode, Refundable: refundable(row.Policies.Cancellations)}, true
}

func refundable(policy *[]cancellation) *bool {
	if policy == nil {
		return nil
	}
	free, unknown := true, false
	for _, entry := range *policy {
		if entry.Nights != nil && *entry.Nights > 0 {
			free = false
		}
		value, validAmount := amount(entry.Amount)
		if validAmount && value > 0 || strings.EqualFold(entry.Type, "NON_REFUNDABLE") {
			free = false
		}
		if entry.Nights == nil && !validAmount {
			unknown = true
		}
	}
	if free && unknown {
		return nil
	}
	return &free
}
