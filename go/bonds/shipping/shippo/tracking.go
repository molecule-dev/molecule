package shippo

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/shipping"
)

type trackEvent struct {
	Status  string                                `json:"status"`
	Details string                                `json:"status_details"`
	Date    string                                `json:"status_date"`
	Place   struct{ City, State, Country string } `json:"location"`
}

func (p *Provider) TrackPackage(ctx context.Context, carrier, number string) (shipping.Tracking, error) {
	if !idPattern.MatchString(carrier) || !idPattern.MatchString(number) {
		return shipping.Tracking{}, ErrInput
	}
	var response struct {
		Carrier string       `json:"carrier"`
		Number  string       `json:"tracking_number"`
		Status  trackEvent   `json:"tracking_status"`
		Events  []trackEvent `json:"tracking_history"`
		ETA     string       `json:"eta"`
	}
	if err := p.call(ctx, http.MethodGet, "/tracks/"+strings.ToLower(carrier)+"/"+number, nil, nil, &response); err != nil {
		return shipping.Tracking{}, err
	}
	result := shipping.Tracking{Carrier: strings.ToLower(response.Carrier), TrackingNumber: response.Number,
		Status: trackingStatus(response.Status.Status), Events: make([]shipping.Event, 0, len(response.Events))}
	for _, row := range response.Events {
		stamp := time.Unix(0, 0).UTC()
		if parsed := trackingDate(row.Date); parsed != nil {
			stamp = *parsed
		}
		location := make([]string, 0, 3)
		for _, part := range []string{row.Place.City, row.Place.State, row.Place.Country} {
			if part != "" {
				location = append(location, part)
			}
		}
		result.Events = append(result.Events, shipping.Event{Timestamp: stamp, Status: trackingStatus(row.Status),
			Description: row.Details, Location: strings.Join(location, ", ")})
	}
	slices.SortStableFunc(result.Events, func(a, b shipping.Event) int { return a.Timestamp.Compare(b.Timestamp) })
	if eta := trackingDate(response.ETA); eta != nil {
		result.EstimatedDelivery = &shipping.Estimate{Latest: eta}
	}
	return result, nil
}

func trackingDate(value string) *time.Time {
	for _, layout := range []string{time.RFC3339Nano, time.DateOnly} {
		if stamp, err := time.Parse(layout, value); err == nil {
			stamp = stamp.UTC()
			return &stamp
		}
	}
	return nil
}

func trackingStatus(value string) shipping.StatusCode {
	switch strings.ToUpper(value) {
	case "PRE_TRANSIT":
		return shipping.PreTransit
	case "TRANSIT":
		return shipping.InTransit
	case "OUT_FOR_DELIVERY":
		return shipping.OutForDelivery
	case "DELIVERED":
		return shipping.Delivered
	case "AVAILABLE_FOR_PICKUP":
		return shipping.Pickup
	case "RETURNED":
		return shipping.ReturnToSender
	case "FAILURE", "CANCELLED", "ERROR":
		return shipping.Failure
	default:
		return shipping.Unknown
	}
}
