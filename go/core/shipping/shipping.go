// Package shipping defines rates, labels, and tracking independently of a carrier.
package shipping

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "shipping"

var ErrUnbonded = errors.New("shipping provider is not configured")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func ListSupportedCarriers(ctx context.Context, registry *bond.Registry) ([]string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.ListSupportedCarriers(ctx)
}

// CreateShipment retains the provider shipment ID needed to purchase a label.
func CreateShipment(ctx context.Context, registry *bond.Registry, shipment Shipment) (Quote, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Quote{}, err
	}
	return provider.CreateShipment(ctx, shipment)
}

func GetRates(ctx context.Context, registry *bond.Registry, shipment Shipment) ([]Rate, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetRates(ctx, shipment)
}

func CreateLabel(ctx context.Context, registry *bond.Registry, shipmentID string, rate Rate) (Label, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Label{}, err
	}
	return provider.CreateLabel(ctx, shipmentID, rate)
}

func VoidLabel(ctx context.Context, registry *bond.Registry, labelID string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.VoidLabel(ctx, labelID)
}

func TrackPackage(ctx context.Context, registry *bond.Registry, carrier, trackingNumber string) (Tracking, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Tracking{}, err
	}
	return provider.TrackPackage(ctx, carrier, trackingNumber)
}

type Address struct {
	Name       string `json:"name,omitempty"`
	Company    string `json:"company,omitempty"`
	Street1    string `json:"street1"`
	Street2    string `json:"street2,omitempty"`
	City       string `json:"city"`
	State      string `json:"state,omitempty"`
	PostalCode string `json:"postalCode"`
	Country    string `json:"country"`
	Phone      string `json:"phone,omitempty"`
	Email      string `json:"email,omitempty"`
}

type Parcel struct {
	Length       float64 `json:"length"`
	Width        float64 `json:"width"`
	Height       float64 `json:"height"`
	Weight       float64 `json:"weight"`
	DistanceUnit string  `json:"distanceUnit,omitempty"`
	MassUnit     string  `json:"massUnit,omitempty"`
}

// Amount carries a decimal string so quotes never round money through floats.
type Amount struct {
	Amount   string `json:"amount"`
	Currency string `json:"currency"`
}

type Estimate struct {
	Earliest     *time.Time `json:"earliest,omitempty"`
	Latest       *time.Time `json:"latest,omitempty"`
	BusinessDays *int       `json:"businessDays,omitempty"`
}

type Shipment struct {
	From          Address  `json:"from"`
	To            Address  `json:"to"`
	Parcels       []Parcel `json:"parcels"`
	ServiceLevel  string   `json:"serviceLevel,omitempty"`
	DeclaredValue *Amount  `json:"declaredValue,omitempty"`
}

type Rate struct {
	Carrier          string    `json:"carrier"`
	Service          string    `json:"service"`
	Amount           Amount    `json:"amount"`
	DeliveryEstimate *Estimate `json:"deliveryEstimate,omitempty"`
	RateID           string    `json:"rateId,omitempty"`
}

type Quote struct {
	ShipmentID string `json:"shipmentId"`
	Rates      []Rate `json:"rates"`
}

type Label struct {
	ID             string  `json:"id"`
	TrackingNumber string  `json:"trackingNumber"`
	LabelURL       string  `json:"labelUrl"`
	Carrier        string  `json:"carrier"`
	Service        string  `json:"service"`
	Amount         *Amount `json:"amount,omitempty"`
}

type StatusCode string

const (
	PreTransit     StatusCode = "pre_transit"
	InTransit      StatusCode = "in_transit"
	OutForDelivery StatusCode = "out_for_delivery"
	Delivered      StatusCode = "delivered"
	Pickup         StatusCode = "available_for_pickup"
	ReturnToSender StatusCode = "return_to_sender"
	Failure        StatusCode = "failure"
	Unknown        StatusCode = "unknown"
)

type Event struct {
	Timestamp   time.Time  `json:"timestamp"`
	Status      StatusCode `json:"status"`
	Description string     `json:"description"`
	Location    string     `json:"location,omitempty"`
}

type Tracking struct {
	Carrier           string     `json:"carrier"`
	TrackingNumber    string     `json:"trackingNumber"`
	Status            StatusCode `json:"status"`
	Events            []Event    `json:"events"`
	EstimatedDelivery *Estimate  `json:"estimatedDelivery,omitempty"`
}

type Provider interface {
	ListSupportedCarriers(context.Context) ([]string, error)
	CreateShipment(context.Context, Shipment) (Quote, error)
	GetRates(context.Context, Shipment) ([]Rate, error)
	CreateLabel(context.Context, string, Rate) (Label, error)
	VoidLabel(context.Context, string) error
	TrackPackage(context.Context, string, string) (Tracking, error)
}
