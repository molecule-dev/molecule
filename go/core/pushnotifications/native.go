package pushnotifications

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type NativePlatform string

const (
	PlatformFCM NativePlatform = "fcm"
	PlatformAPN NativePlatform = "apn"
)

type DevicePlatform string

const (
	PlatformWeb       DevicePlatform = "web"
	DevicePlatformFCM DevicePlatform = "fcm"
	DevicePlatformAPN DevicePlatform = "apn"
)

type NativeSubscription struct {
	RegistrationID   string `json:"registrationId"`
	RegistrationType string `json:"registrationType,omitempty"`
}

type DeviceTarget struct {
	ID               string `json:"id,omitempty"`
	PushPlatform     string `json:"pushPlatform,omitempty"`
	PushSubscription any    `json:"pushSubscription"`
}

type NativeBatchResult struct {
	Token  string  `json:"token"`
	Result *Result `json:"result,omitempty"`
	Error  error   `json:"error,omitempty"`
}

type DeviceBatchResult struct {
	Target   DeviceTarget   `json:"target"`
	Platform DevicePlatform `json:"platform"`
	Result   *Result        `json:"result,omitempty"`
	Error    error          `json:"error,omitempty"`
}

type NativeProvider interface {
	Platform() NativePlatform
	Send(ctx context.Context, token string, payload Payload, options *Options) (Result, error)
	SendMany(ctx context.Context, tokens []string, payload Payload, options *Options) []NativeBatchResult
}

type statusCodedError interface {
	error
	HTTPStatusCode() int
}

func SetNativeProvider(registry *bond.Registry, platform NativePlatform, provider NativeProvider) error {
	return bond.ReplaceNamed(registry, Category, string(platform), provider)
}

func GetNativeProvider(registry *bond.Registry, platform NativePlatform) (NativeProvider, bool) {
	return bond.GetNamed[NativeProvider](registry, Category, string(platform))
}

func HasNativeProvider(registry *bond.Registry, platform NativePlatform) bool {
	_, ok := GetNativeProvider(registry, platform)
	return ok
}

func RequireNativeProvider(registry *bond.Registry, platform NativePlatform) (NativeProvider, error) {
	provider, err := bond.RequireNamed[NativeProvider](registry, Category, string(platform))
	if err != nil {
		return nil, fmt.Errorf("%w: native platform %q: %w", ErrUnbonded, platform, err)
	}
	return provider, nil
}

func ExtractNativeToken(subscription any) string {
	switch v := subscription.(type) {
	case string:
		return strings.TrimSpace(v)
	case NativeSubscription:
		return strings.TrimSpace(v.RegistrationID)
	case *NativeSubscription:
		if v == nil {
			return ""
		}
		return strings.TrimSpace(v.RegistrationID)
	case map[string]any:
		if id, ok := v["registrationId"].(string); ok && strings.TrimSpace(id) != "" {
			return strings.TrimSpace(id)
		}
		if tok, ok := v["token"].(string); ok && strings.TrimSpace(tok) != "" {
			return strings.TrimSpace(tok)
		}
	}
	return ""
}

func extractWebSubscription(subscription any) (Subscription, bool) {
	switch v := subscription.(type) {
	case Subscription:
		if v.Endpoint != "" && v.Keys.P256DH != "" && v.Keys.Auth != "" {
			return v, true
		}
	case *Subscription:
		if v != nil && v.Endpoint != "" && v.Keys.P256DH != "" && v.Keys.Auth != "" {
			return *v, true
		}
	case map[string]any:
		raw, err := json.Marshal(v)
		if err != nil {
			return Subscription{}, false
		}
		var sub Subscription
		if json.Unmarshal(raw, &sub) == nil && sub.Endpoint != "" && sub.Keys.P256DH != "" && sub.Keys.Auth != "" {
			return sub, true
		}
	}
	return Subscription{}, false
}

func ResolveDevicePlatform(target DeviceTarget) DevicePlatform {
	switch strings.ToLower(strings.TrimSpace(target.PushPlatform)) {
	case "web":
		return PlatformWeb
	case "fcm":
		return DevicePlatformFCM
	case "apn":
		return DevicePlatformAPN
	}
	if _, ok := extractWebSubscription(target.PushSubscription); ok {
		return PlatformWeb
	}
	switch v := target.PushSubscription.(type) {
	case NativeSubscription:
		if strings.EqualFold(v.RegistrationType, "FCM") {
			return DevicePlatformFCM
		}
		if v.RegistrationID != "" {
			return DevicePlatformAPN
		}
	case *NativeSubscription:
		if v != nil {
			if strings.EqualFold(v.RegistrationType, "FCM") {
				return DevicePlatformFCM
			}
			if v.RegistrationID != "" {
				return DevicePlatformAPN
			}
		}
	case map[string]any:
		if rt, ok := v["registrationType"].(string); ok && strings.EqualFold(rt, "FCM") {
			return DevicePlatformFCM
		}
		if _, ok := v["registrationId"].(string); ok {
			return DevicePlatformAPN
		}
	}
	return PlatformWeb
}

func SendToDevice(ctx context.Context, registry *bond.Registry, target DeviceTarget, payload Payload, options *Options) (Result, error) {
	platform := ResolveDevicePlatform(target)
	if platform == PlatformWeb {
		sub, ok := extractWebSubscription(target.PushSubscription)
		if !ok {
			return Result{}, fmt.Errorf("%w: invalid Web Push subscription", ErrInvalid)
		}
		return Send(ctx, registry, sub, payload, options)
	}
	token := ExtractNativeToken(target.PushSubscription)
	if token == "" {
		return Result{}, fmt.Errorf("%w: invalid %s push subscription", ErrInvalid, strings.ToUpper(string(platform)))
	}
	provider, err := RequireNativeProvider(registry, NativePlatform(platform))
	if err != nil {
		return Result{}, err
	}
	return provider.Send(ctx, token, payload, options)
}

func SendToDevices(ctx context.Context, registry *bond.Registry, targets []DeviceTarget, payload Payload, options *Options) []DeviceBatchResult {
	results := make([]DeviceBatchResult, len(targets))
	var wg sync.WaitGroup
	for i, target := range targets {
		wg.Go(func() {
			platform := ResolveDevicePlatform(target)
			res, err := SendToDevice(ctx, registry, target, payload, options)
			out := DeviceBatchResult{Target: target, Platform: platform, Error: err}
			if err == nil {
				out.Result = &res
			}
			results[i] = out
		})
	}
	wg.Wait()
	return results
}

func isGoneStatus(err error) bool {
	var coded statusCodedError
	if errors.As(err, &coded) {
		code := coded.HTTPStatusCode()
		return code == 404 || code == 410
	}
	return false
}
