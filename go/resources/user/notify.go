package user

import (
	"context"
	"encoding/json"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/resources/device"
)

// PushDeviceLister resolves devices that have active push subscriptions for a user.
// *device.Service satisfies this interface.
type PushDeviceLister interface {
	GetWithPushSubscription(ctx context.Context, userID string) ([]device.PushBinding, error)
}

// NotifyOptions configures a push notification dispatched to a user's other devices.
type NotifyOptions struct {
	UserID   string
	DeviceID string
	Title    string
	TitleKey string
	Body     string
	BodyKey  string
	// Optional explicit overrides; when nil, Notify resolves bonds from registry.
	Devices PushDeviceLister
	Push    pushnotifications.Sender
	Logger  logger.Logger
}

// Notify sends a push notification to all of a user's subscribed devices except
// opts.DeviceID. When either the push provider or the device lister is absent,
// Notify silently no-ops. Per-device send failures are logged and never abort
// delivery to remaining devices.
func Notify(ctx context.Context, registry *bond.Registry, opts NotifyOptions) {
	if opts.UserID == "" {
		return
	}
	log := opts.Logger
	if log == nil && registry != nil {
		log, _ = bond.Get[logger.Logger](registry, logger.Category)
	}
	pushSender := opts.Push
	if pushSender == nil && registry != nil {
		pushSender, _ = bond.Get[pushnotifications.Sender](registry, pushnotifications.Category)
	}
	if pushSender == nil {
		return
	}
	devices := opts.Devices
	if devices == nil && registry != nil {
		devices, _ = bond.Get[PushDeviceLister](registry, device.Category)
	}
	if devices == nil {
		return
	}
	bindings, err := devices.GetWithPushSubscription(ctx, opts.UserID)
	if err != nil {
		if log != nil {
			log.Log(ctx, logger.Error, "notify error", logger.Field{Key: "userId", Value: opts.UserID}, logger.Field{Key: "error", Value: err.Error()})
		}
		return
	}
	data := make(map[string]any, 2)
	if opts.TitleKey != "" {
		data["titleKey"] = opts.TitleKey
	}
	if opts.BodyKey != "" {
		data["bodyKey"] = opts.BodyKey
	}
	var payloadData map[string]any
	if len(data) > 0 {
		payloadData = data
	}
	payload := pushnotifications.Payload{
		Title: opts.Title,
		Options: &pushnotifications.Display{
			Body: opts.Body,
			Data: payloadData,
		},
	}
	for _, binding := range bindings {
		if binding.ID == opts.DeviceID || len(binding.PushSubscription) == 0 {
			continue
		}
		var sub pushnotifications.Subscription
		if err := json.Unmarshal(binding.PushSubscription, &sub); err != nil {
			if log != nil {
				log.Log(ctx, logger.Error, "Failed to parse push subscription", logger.Field{Key: "deviceId", Value: binding.ID}, logger.Field{Key: "error", Value: err.Error()})
			}
			continue
		}
		if _, err := pushSender.Send(ctx, sub, payload, nil); err != nil && log != nil {
			log.Log(ctx, logger.Error, "Failed to send push to device", logger.Field{Key: "deviceId", Value: binding.ID}, logger.Field{Key: "error", Value: err.Error()})
		}
	}
}
