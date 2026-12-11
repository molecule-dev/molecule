package easypost

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/shipping"
)

type trackingLocation struct {
	City    string `json:"city"`
	State   string `json:"state"`
	Country string `json:"country"`
}

type trackingDetail struct {
	Timestamp string           `json:"datetime"`
	Status    string           `json:"status"`
	Message   string           `json:"message"`
	Location  trackingLocation `json:"tracking_location"`
}

func trackingStatus(raw string) shipping.StatusCode {
	code := shipping.StatusCode(strings.ToLower(raw))
	switch code {
	case shipping.PreTransit, shipping.InTransit, shipping.OutForDelivery, shipping.Delivered, shipping.Pickup, shipping.ReturnToSender, shipping.Failure:
		return code
	case "cancelled", "error":
		return shipping.Failure
	default:
		return shipping.Unknown
	}
}

func (p *Provider) TrackPackage(ctx context.Context, carrier, number string) (shipping.Tracking, error) {
	if !identifier.MatchString(carrier) || !identifier.MatchString(number) {
		return shipping.Tracking{}, ErrInput
	}
	var result struct {
		Carrier  string           `json:"carrier"`
		Number   string           `json:"tracking_code"`
		Status   string           `json:"status"`
		Estimate string           `json:"est_delivery_date"`
		Details  []trackingDetail `json:"tracking_details"`
	}
	payload := map[string]map[string]string{"tracker": {"carrier": carrier, "tracking_code": number}}
	if err := p.call(ctx, http.MethodPost, "/trackers", payload, &result); err != nil {
		return shipping.Tracking{}, err
	}
	if result.Carrier == "" || result.Number == "" {
		return shipping.Tracking{}, ErrResponse
	}
	tracking := shipping.Tracking{Carrier: strings.ToLower(result.Carrier), TrackingNumber: result.Number,
		Status: trackingStatus(result.Status), Events: make([]shipping.Event, 0, len(result.Details))}
	if date := parseTime(result.Estimate); date != nil {
		tracking.EstimatedDelivery = &shipping.Estimate{Latest: date}
	}
	for _, detail := range result.Details {
		at := time.Unix(0, 0).UTC()
		if timestamp := parseTime(detail.Timestamp); timestamp != nil {
			at = *timestamp
		}
		var location []string
		for _, part := range []string{detail.Location.City, detail.Location.State, detail.Location.Country} {
			if part != "" {
				location = append(location, part)
			}
		}
		tracking.Events = append(tracking.Events, shipping.Event{
			Timestamp: at, Status: trackingStatus(detail.Status), Description: detail.Message, Location: strings.Join(location, ", "),
		})
	}
	return tracking, nil
}
