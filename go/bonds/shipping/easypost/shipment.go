package easypost

import (
	"context"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/shipping"
)

type address struct {
	Name    string `json:"name,omitempty"`
	Company string `json:"company,omitempty"`
	Street  string `json:"street1"`
	Line2   string `json:"street2,omitempty"`
	City    string `json:"city"`
	State   string `json:"state,omitempty"`
	ZIP     string `json:"zip"`
	Country string `json:"country"`
	Phone   string `json:"phone,omitempty"`
	Email   string `json:"email,omitempty"`
}

func providerAddress(value shipping.Address) address {
	return address{Name: value.Name, Company: value.Company, Street: value.Street1, Line2: value.Street2,
		City: value.City, State: value.State, ZIP: value.PostalCode, Country: value.Country, Phone: value.Phone, Email: value.Email}
}

type parcel struct {
	Length float64 `json:"length"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
	Weight float64 `json:"weight"`
}

func round(value float64) float64 { return math.Round(value*1e4) / 1e4 }

func providerParcel(value shipping.Parcel) (parcel, error) {
	divisor := 1.0
	switch value.DistanceUnit {
	case "", "in":
	case "cm":
		divisor = 2.54
	default:
		return parcel{}, ErrInput
	}
	weight := value.Weight
	switch value.MassUnit {
	case "", "lb":
		weight *= 16
	case "oz":
	case "g":
		weight /= 28.3495
	case "kg":
		weight = weight * 1000 / 28.3495
	default:
		return parcel{}, ErrInput
	}
	out := parcel{Length: round(value.Length / divisor), Width: round(value.Width / divisor), Height: round(value.Height / divisor), Weight: round(weight)}
	for _, measurement := range []float64{out.Length, out.Width, out.Height, out.Weight} {
		if measurement <= 0 || math.IsNaN(measurement) || math.IsInf(measurement, 0) {
			return parcel{}, ErrInput
		}
	}
	return out, nil
}

type rate struct {
	ID       string `json:"id"`
	Carrier  string `json:"carrier"`
	Service  string `json:"service"`
	Amount   string `json:"rate"`
	Currency string `json:"currency"`
	Days     *int   `json:"delivery_days"`
	Estimate *int   `json:"est_delivery_days"`
	Date     string `json:"delivery_date"`
}

type shipment struct {
	ID       string `json:"id"`
	Rates    []rate `json:"rates"`
	Selected *rate  `json:"selected_rate"`
	Tracking string `json:"tracking_code"`
	Label    struct {
		URL string `json:"label_url"`
	} `json:"postage_label"`
}

func parseTime(value string) *time.Time {
	for _, layout := range []string{time.RFC3339Nano, time.DateOnly} {
		if result, err := time.Parse(layout, value); err == nil {
			return &result
		}
	}
	return nil
}

func (r rate) normalized() (shipping.Rate, error) {
	if !identifier.MatchString(r.ID) || r.Carrier == "" || r.Service == "" || !decimal.MatchString(r.Amount) || !currency.MatchString(r.Currency) {
		return shipping.Rate{}, ErrResponse
	}
	out := shipping.Rate{Carrier: strings.ToLower(r.Carrier), Service: r.Service, RateID: r.ID,
		Amount: shipping.Amount{Amount: r.Amount, Currency: r.Currency}}
	days := r.Days
	if days == nil {
		days = r.Estimate
	}
	date := parseTime(r.Date)
	if days != nil || date != nil {
		out.DeliveryEstimate = &shipping.Estimate{Latest: date, BusinessDays: days}
	}
	return out, nil
}

func (result shipment) quote() (shipping.Quote, error) {
	if !identifier.MatchString(result.ID) || result.Rates == nil {
		return shipping.Quote{}, ErrResponse
	}
	quote := shipping.Quote{ShipmentID: result.ID, Rates: make([]shipping.Rate, 0, len(result.Rates))}
	for _, data := range result.Rates {
		rate, err := data.normalized()
		if err != nil {
			return shipping.Quote{}, err
		}
		quote.Rates = append(quote.Rates, rate)
	}
	return quote, nil
}

func (p *Provider) CreateShipment(ctx context.Context, input shipping.Shipment) (shipping.Quote, error) {
	if len(input.Parcels) != 1 {
		return shipping.Quote{}, ErrInput
	}
	pkg, err := providerParcel(input.Parcels[0])
	if err != nil {
		return shipping.Quote{}, err
	}
	type shipmentRequest struct {
		From   address `json:"from_address"`
		To     address `json:"to_address"`
		Parcel parcel  `json:"parcel"`
	}
	payload := struct {
		Shipment shipmentRequest `json:"shipment"`
	}{Shipment: shipmentRequest{From: providerAddress(input.From), To: providerAddress(input.To), Parcel: pkg}}
	var result shipment
	if err := p.call(ctx, http.MethodPost, "/shipments", payload, &result); err != nil {
		return shipping.Quote{}, err
	}
	return result.quote()
}

func (p *Provider) GetRates(ctx context.Context, input shipping.Shipment) ([]shipping.Rate, error) {
	quote, err := p.CreateShipment(ctx, input)
	return quote.Rates, err
}

func (p *Provider) CreateLabel(ctx context.Context, id string, selected shipping.Rate) (shipping.Label, error) {
	if !p.config.AllowLabelWrites {
		return shipping.Label{}, ErrLabelWrites
	}
	if !identifier.MatchString(id) || !identifier.MatchString(selected.RateID) {
		return shipping.Label{}, ErrInput
	}
	base := "/shipments/" + id
	var data shipment
	if err := p.call(ctx, http.MethodGet, base, nil, &data); err != nil {
		return shipping.Label{}, err
	}
	quote, err := data.quote()
	if err != nil {
		return shipping.Label{}, err
	}
	index := slices.IndexFunc(quote.Rates, func(rate shipping.Rate) bool {
		return rate.RateID == selected.RateID && rate.Amount == selected.Amount
	})
	if quote.ShipmentID != id || index < 0 {
		return shipping.Label{}, ErrRate
	}
	actual := quote.Rates[index]
	var bought shipment
	payload := map[string]map[string]string{"rate": {"id": actual.RateID}}
	if err := p.call(ctx, http.MethodPost, base+"/buy", payload, &bought); err != nil {
		return shipping.Label{}, err
	}
	if bought.ID != id {
		return shipping.Label{}, ErrResponse
	}
	if bought.Selected != nil {
		confirmed := *bought.Selected
		if confirmed.ID == "" {
			confirmed.ID = actual.RateID
		}
		if confirmed.ID != actual.RateID {
			return shipping.Label{}, ErrResponse
		}
		actual, err = confirmed.normalized()
		if err != nil {
			return shipping.Label{}, err
		}
	}
	return shipping.Label{ID: bought.ID, TrackingNumber: bought.Tracking, LabelURL: bought.Label.URL,
		Carrier: actual.Carrier, Service: actual.Service, Amount: &actual.Amount}, nil
}

func (p *Provider) VoidLabel(ctx context.Context, id string) error {
	if !p.config.AllowLabelWrites {
		return ErrLabelWrites
	}
	if !identifier.MatchString(id) {
		return ErrInput
	}
	return p.call(ctx, http.MethodPost, "/shipments/"+id+"/refund", nil, nil)
}
