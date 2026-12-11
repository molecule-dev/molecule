package device

import (
	"bytes"
	"encoding/json"
)

type Update struct {
	Name                *string
	PushPlatform        *string
	PushSubscription    json.RawMessage
	HasPushSubscription *bool
}

// ParseUpdate validates recognized properties and drops unknown properties.
func ParseUpdate(raw json.RawMessage) (Update, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return Update{}, ErrDevice
	}
	var update Update
	if field, present := fields["name"]; present {
		update.Name = valueOf[string](field)
		if update.Name == nil {
			return Update{}, ErrDevice
		}
	}
	if field, present := fields["pushPlatform"]; present {
		update.PushPlatform = valueOf[string](field)
		if update.PushPlatform == nil {
			return Update{}, ErrDevice
		}
		switch *update.PushPlatform {
		case "web", "fcm", "apn":
		default:
			return Update{}, ErrDevice
		}
	}
	if field, present := fields["hasPushSubscription"]; present {
		update.HasPushSubscription = valueOf[bool](field)
		if update.HasPushSubscription == nil {
			return Update{}, ErrDevice
		}
	}
	if field, present := fields["pushSubscription"]; present {
		subscription, err := normalizeSubscription(field)
		if err != nil {
			return Update{}, err
		}
		update.PushSubscription = subscription
	}
	return update, nil
}

func valueOf[T any](raw json.RawMessage) *T {
	var value *T
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil
	}
	return value
}

func normalizeSubscription(raw json.RawMessage) (json.RawMessage, error) {
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return json.RawMessage("null"), nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, ErrDevice
	}
	if registration := valueOf[string](fields["registrationId"]); registration != nil {
		result := map[string]string{"registrationId": *registration}
		if kind := valueOf[string](fields["registrationType"]); kind != nil && *kind == "FCM" {
			result["registrationType"] = *kind
		}
		return json.Marshal(result)
	}
	result := make(map[string]any, 2)
	if endpoint, present := fields["endpoint"]; present {
		value := valueOf[string](endpoint)
		if value == nil {
			return nil, ErrDevice
		}
		result["endpoint"] = *value
	}
	if keys, present := fields["keys"]; present {
		var properties map[string]json.RawMessage
		if json.Unmarshal(keys, &properties) != nil {
			return nil, ErrDevice
		}
		p256dh, auth := valueOf[string](properties["p256dh"]), valueOf[string](properties["auth"])
		if p256dh == nil || auth == nil {
			return nil, ErrDevice
		}
		result["keys"] = map[string]string{"p256dh": *p256dh, "auth": *auth}
	}
	return json.Marshal(result)
}
