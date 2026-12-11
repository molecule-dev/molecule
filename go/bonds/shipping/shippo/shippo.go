// Package shippo implements carrier quotes, labels, refunds, and tracking.
package shippo

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/shipping"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var (
	ErrInput       = errors.New("shippo: invalid shipping input")
	ErrResponse    = errors.New("shippo: invalid provider response")
	ErrLabelWrites = errors.New("shippo: label purchases and refunds are disabled")
	ErrRate        = errors.New("shippo: the rate and price must match the shipment")
	ErrTransaction = errors.New("shippo: provider did not complete the label transaction")
	idPattern      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	decimal        = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+)?$`)
	countryCode    = regexp.MustCompile(`^[A-Z]{2}$`)
	currencyCode   = regexp.MustCompile(`^[A-Z]{3}$`)
	carriers       = []string{"usps", "ups", "fedex", "dhl_express", "dhl_ecommerce", "canada_post", "royal_mail", "australia_post", "aramex", "on_trac", "lasership", "purolator"}
)

type Config struct {
	APIKey           string `json:"-"`
	BaseURL          string `json:"-"`
	AllowLabelWrites bool
	Timeout          time.Duration
	HTTP             httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Shippo shipping configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	wire        vendorwire.Transport
	token       string
	labelWrites bool
}

var _ shipping.Provider = (*Provider)(nil)

// SecretDefinitions describes the Shippo sandbox or live API token.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{Key: "SHIPPO_API_KEY", Required: &required,
		Description: "Shippo API token — Copy the test or live token from Shippo → Settings → API.",
		HelpURL:     "https://apps.goshippo.com/settings/api", Example: "shippo_test_..."}}
}

func New(cfg Config) (*Provider, error) {
	deployment := os.Getenv("SHIPPO_API_URL")
	if deployment == "" {
		deployment = "https://api.goshippo.com"
	}
	cfg.BaseURL, cfg.APIKey = vendorwire.ScopedAPIKey(cfg.BaseURL, deployment, cfg.APIKey, "SHIPPO_API_KEY", cfg.HTTP != nil)
	if cfg.APIKey == "" {
		settings := secrets.New(nil)
		if err := settings.Register(SecretDefinitions()...); err != nil {
			return nil, err
		}
		return nil, settings.NotConfigured("SHIPPO_API_KEY", "shipping")
	}
	if strings.ContainsAny(cfg.APIKey, "\x00\r\n") {
		return nil, errors.New("shippo: invalid API key")
	}
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, token: cfg.APIKey, labelWrites: cfg.AllowLabelWrites}, nil
}

func (*Provider) String() string     { return "Shippo shipping provider" }
func (p *Provider) GoString() string { return p.String() }

func (*Provider) ListSupportedCarriers(ctx context.Context) ([]string, error) {
	return slices.Clone(carriers), ctx.Err()
}

func (p *Provider) Probe(ctx context.Context) error {
	return p.call(ctx, http.MethodGet, "/carrier_accounts/", url.Values{"results": {"1"}}, nil, nil)
}

type address struct {
	Name    string `json:"name,omitempty"`
	Company string `json:"company,omitempty"`
	Street1 string `json:"street1"`
	Street2 string `json:"street2,omitempty"`
	City    string `json:"city"`
	State   string `json:"state,omitempty"`
	ZIP     string `json:"zip"`
	Country string `json:"country"`
	Phone   string `json:"phone,omitempty"`
	Email   string `json:"email,omitempty"`
}

type parcel struct {
	Length       string `json:"length"`
	Width        string `json:"width"`
	Height       string `json:"height"`
	Weight       string `json:"weight"`
	DistanceUnit string `json:"distance_unit"`
	MassUnit     string `json:"mass_unit"`
}

type rateData struct {
	ID            string `json:"object_id"`
	Provider      string `json:"provider"`
	Amount        string `json:"amount"`
	Currency      string `json:"currency"`
	EstimatedDays *int   `json:"estimated_days"`
	Service       struct {
		Name  *string `json:"name"`
		Token string  `json:"token"`
	} `json:"servicelevel"`
}

type shipmentData struct {
	ID    string     `json:"object_id"`
	Rates []rateData `json:"rates"`
}

func (p *Provider) CreateShipment(ctx context.Context, item shipping.Shipment) (shipping.Quote, error) {
	if len(item.Parcels) == 0 || !validAddress(item.From) || !validAddress(item.To) {
		return shipping.Quote{}, ErrInput
	}
	parcels := make([]parcel, len(item.Parcels))
	for i, input := range item.Parcels {
		value, err := toParcel(input)
		if err != nil {
			return shipping.Quote{}, err
		}
		parcels[i] = value
	}
	payload := struct {
		From    address  `json:"address_from"`
		To      address  `json:"address_to"`
		Parcels []parcel `json:"parcels"`
		Async   bool     `json:"async"`
	}{From: toAddress(item.From), To: toAddress(item.To), Parcels: parcels}
	var response shipmentData
	if err := p.call(ctx, http.MethodPost, "/shipments/", nil, payload, &response); err != nil {
		return shipping.Quote{}, err
	}
	return response.quote()
}

func (p *Provider) GetRates(ctx context.Context, shipment shipping.Shipment) ([]shipping.Rate, error) {
	quote, err := p.CreateShipment(ctx, shipment)
	return quote.Rates, err
}

func (p *Provider) CreateLabel(ctx context.Context, shipment string, selected shipping.Rate) (shipping.Label, error) {
	if !p.labelWrites {
		return shipping.Label{}, ErrLabelWrites
	}
	if !idPattern.MatchString(shipment) || !idPattern.MatchString(selected.RateID) {
		return shipping.Label{}, ErrInput
	}
	var data shipmentData
	if err := p.call(ctx, http.MethodGet, "/shipments/"+shipment, nil, nil, &data); err != nil {
		return shipping.Label{}, err
	}
	if data.ID != shipment {
		return shipping.Label{}, ErrRate
	}
	quote, err := data.quote()
	if err != nil {
		return shipping.Label{}, err
	}
	index := slices.IndexFunc(quote.Rates, func(rate shipping.Rate) bool {
		return rate.RateID == selected.RateID && rate.Amount == selected.Amount
	})
	if index < 0 {
		return shipping.Label{}, ErrRate
	}
	rate := quote.Rates[index]
	payload := struct {
		Rate     string `json:"rate"`
		FileType string `json:"label_file_type"`
		Async    bool   `json:"async"`
	}{Rate: rate.RateID, FileType: "PDF"}
	var response struct {
		ID       string `json:"object_id"`
		Status   string `json:"status"`
		Tracking string `json:"tracking_number"`
		URL      string `json:"label_url"`
	}
	if err := p.call(ctx, http.MethodPost, "/transactions/", nil, payload, &response); err != nil {
		return shipping.Label{}, err
	}
	if !strings.EqualFold(response.Status, "SUCCESS") {
		return shipping.Label{}, ErrTransaction
	}
	if response.ID == "" {
		return shipping.Label{}, ErrResponse
	}
	return shipping.Label{ID: response.ID, TrackingNumber: response.Tracking, LabelURL: response.URL,
		Carrier: rate.Carrier, Service: rate.Service, Amount: &rate.Amount}, nil
}

func (p *Provider) VoidLabel(ctx context.Context, label string) error {
	if !p.labelWrites {
		return ErrLabelWrites
	}
	if !idPattern.MatchString(label) {
		return ErrInput
	}
	var result struct{ Status string }
	if err := p.call(ctx, http.MethodPost, "/refunds/", nil, map[string]any{"transaction": label, "async": false}, &result); err != nil {
		return err
	}
	switch strings.ToUpper(result.Status) {
	case "ERROR", "FAILED", "REJECTED", "FAILURE":
		return ErrTransaction
	}
	return nil
}

func (p *Provider) call(ctx context.Context, method, path string, query url.Values, input, output any) error {
	response, err := p.wire.Do(ctx, httpclient.Request{Method: method, URL: path, Query: query, Body: input,
		Header: http.Header{"Authorization": {"ShippoToken " + p.token}, "Accept": {"application/json"}}})
	if err == nil && output != nil && len(response.Body) > 0 && json.Unmarshal(response.Body, output) != nil {
		return ErrResponse
	}
	return err
}

func (data shipmentData) quote() (shipping.Quote, error) {
	if !idPattern.MatchString(data.ID) {
		return shipping.Quote{}, ErrResponse
	}
	quote := shipping.Quote{ShipmentID: data.ID, Rates: make([]shipping.Rate, 0, len(data.Rates))}
	for _, row := range data.Rates {
		if !idPattern.MatchString(row.ID) || row.Provider == "" || !decimal.MatchString(row.Amount) || !currencyCode.MatchString(row.Currency) {
			return shipping.Quote{}, ErrResponse
		}
		service := row.Service.Token
		if row.Service.Name != nil {
			service = *row.Service.Name
		}
		rate := shipping.Rate{RateID: row.ID, Carrier: strings.ToLower(row.Provider), Service: service,
			Amount: shipping.Amount{Amount: row.Amount, Currency: row.Currency}}
		if row.EstimatedDays != nil && *row.EstimatedDays >= 0 {
			rate.DeliveryEstimate = &shipping.Estimate{BusinessDays: row.EstimatedDays}
		}
		quote.Rates = append(quote.Rates, rate)
	}
	return quote, nil
}

func toAddress(value shipping.Address) address {
	return address{Name: value.Name, Company: value.Company, Street1: value.Street1, Street2: value.Street2,
		City: value.City, State: value.State, ZIP: value.PostalCode, Country: strings.ToUpper(value.Country), Phone: value.Phone, Email: value.Email}
}

func validAddress(value shipping.Address) bool {
	return strings.TrimSpace(value.Street1) != "" && strings.TrimSpace(value.City) != "" && countryCode.MatchString(strings.ToUpper(value.Country))
}

func toParcel(value shipping.Parcel) (parcel, error) {
	for _, size := range []float64{value.Length, value.Width, value.Height, value.Weight} {
		if size <= 0 || math.IsNaN(size) || math.IsInf(size, 0) {
			return parcel{}, ErrInput
		}
	}
	if value.DistanceUnit == "" {
		value.DistanceUnit = "in"
	}
	if value.MassUnit == "" {
		value.MassUnit = "lb"
	}
	if !slices.Contains([]string{"in", "cm"}, value.DistanceUnit) || !slices.Contains([]string{"lb", "oz", "kg", "g"}, value.MassUnit) {
		return parcel{}, ErrInput
	}
	return parcel{Length: number(value.Length), Width: number(value.Width), Height: number(value.Height), Weight: number(value.Weight),
		DistanceUnit: value.DistanceUnit, MassUnit: value.MassUnit}, nil
}

func number(value float64) string { return strconv.FormatFloat(value, 'f', -1, 64) }
