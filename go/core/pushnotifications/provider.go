package pushnotifications

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrUnbonded = errors.New("push notification provider is not configured")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.GetSingleton[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnbonded, err)
	}
	return provider, nil
}

func Configure(registry *bond.Registry, config *VAPIDConfig) error {
	provider, err := RequireProvider(registry)
	if err != nil {
		return err
	}
	return provider.Configure(config)
}

func Send(ctx context.Context, registry *bond.Registry, subscription Subscription, payload Payload, options *Options) (Result, error) {
	provider, err := RequireProvider(registry)
	if err != nil {
		return Result{}, err
	}
	return send(ctx, provider, subscription, payload, options)
}

func SendManyForApp(ctx context.Context, registry *bond.Registry, subscriptions []Subscription, payload Payload, options *Options) ([]BatchResult, error) {
	provider, err := RequireProvider(registry)
	if err != nil {
		return nil, err
	}
	results := slices.Clone(provider.SendMany(ctx, subscriptions, payload, options))
	for i := range results {
		if results[i].Error == nil && results[i].Result != nil && results[i].Result.StatusCode >= 400 {
			results[i].Error = &DeliveryError{*results[i].Result}
			results[i].Result = nil
		}
	}
	return results, nil
}

func GenerateVAPIDKeys(registry *bond.Registry) (VAPIDKeys, error) {
	provider, err := RequireProvider(registry)
	if err != nil {
		return VAPIDKeys{}, err
	}
	return provider.GenerateVAPIDKeys()
}

func GetPublicKey(registry *bond.Registry) (string, error) {
	provider, err := RequireProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.PublicKey(), nil
}

func FetchPublicKeyForApp(ctx context.Context, registry *bond.Registry) (string, error) {
	provider, err := RequireProvider(registry)
	if err != nil {
		return "", err
	}
	return FetchPublicKey(ctx, provider)
}

func send(ctx context.Context, provider Sender, subscription Subscription, payload Payload, options *Options) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	if provider == nil {
		return Result{}, ErrUnbonded
	}
	result, err := provider.Send(ctx, subscription, payload, options)
	if err == nil && result.StatusCode >= 400 {
		return Result{}, &DeliveryError{result}
	}
	return result, err
}
