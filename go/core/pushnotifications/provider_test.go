package pushnotifications_test

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type pushFixture struct {
	public string
}

func (p *pushFixture) Configure(config *pushnotifications.VAPIDConfig) error {
	if config == nil {
		return pushnotifications.ErrInvalid
	}
	p.public = config.PublicKey
	return nil
}

func (*pushFixture) Send(_ context.Context, subscription pushnotifications.Subscription, _ pushnotifications.Payload, _ *pushnotifications.Options) (pushnotifications.Result, error) {
	if strings.HasSuffix(subscription.Endpoint, "/go-removed") {
		return pushnotifications.Result{StatusCode: http.StatusGone}, nil
	}
	return pushnotifications.Result{StatusCode: http.StatusCreated}, nil
}

func (p *pushFixture) SendMany(ctx context.Context, subscriptions []pushnotifications.Subscription, payload pushnotifications.Payload, options *pushnotifications.Options) []pushnotifications.BatchResult {
	results := make([]pushnotifications.BatchResult, 0, len(subscriptions))
	for _, subscription := range subscriptions {
		result, err := p.Send(ctx, subscription, payload, options)
		results = append(results, pushnotifications.BatchResult{Subscription: subscription, Result: &result, Error: err})
	}
	return results
}

func (*pushFixture) GenerateVAPIDKeys() (pushnotifications.VAPIDKeys, error) {
	return pushnotifications.VAPIDKeys{PublicKey: "go-fixture-public", PrivateKey: "go-fixture-private"}, nil
}

func (p *pushFixture) PublicKey() string { return p.public }

type hostedFixture struct{ pushFixture }

func (*hostedFixture) FetchPublicKey(context.Context) (string, error) { return "go-hosted-public", nil }

func TestPushNotificationProviderRegistryAndBatch(t *testing.T) {
	ctx := t.Context()
	registry := new(bond.Registry)
	local := new(pushFixture)
	if err := bond.RegisterNamed(registry, pushnotifications.Category, "go-alternate", local); err != nil || pushnotifications.HasProvider(registry) {
		t.Fatal("a named push provider became implicitly active")
	}
	if _, err := pushnotifications.FetchPublicKeyForApp(ctx, registry); !errors.Is(err, pushnotifications.ErrUnbonded) {
		t.Fatal("missing push provider did not fail configuration lookup")
	}
	if err := pushnotifications.SetProvider(registry, local); err != nil || !pushnotifications.HasProvider(registry) {
		t.Fatal("explicit push provider was not installed")
	}
	keys, err := pushnotifications.GenerateVAPIDKeys(registry)
	if err != nil || keys.PublicKey == "" || keys.PrivateKey == "" {
		t.Fatal("the configured push provider did not generate fixture keys")
	}
	if err := pushnotifications.Configure(registry, &pushnotifications.VAPIDConfig{VAPIDKeys: keys, Subject: "go-push@example.test"}); err != nil {
		t.Fatal("VAPID settings were not delivered to the active provider")
	}
	if current, err := pushnotifications.GetPublicKey(registry); err != nil || current != keys.PublicKey {
		t.Fatal("configured public key could not be resolved")
	}
	if current, err := pushnotifications.FetchPublicKeyForApp(ctx, registry); err != nil || current != keys.PublicKey {
		t.Fatal("fetch did not fall back to the same local public key")
	}
	subscriptions := []pushnotifications.Subscription{{Endpoint: "https://example.invalid/go-receiver"}, {Endpoint: "https://example.invalid/go-removed"}}
	payload := pushnotifications.Payload{Title: "go-notification"}
	if result, err := pushnotifications.Send(ctx, registry, subscriptions[0], payload, nil); err != nil || result.StatusCode != http.StatusCreated {
		t.Fatal("single send did not preserve its successful delivery result")
	}
	if _, err := pushnotifications.Send(ctx, registry, subscriptions[1], payload, nil); !pushnotifications.Gone(err) {
		t.Fatal("single send did not classify a retired subscription")
	}
	batch, err := pushnotifications.SendManyForApp(ctx, registry, subscriptions, payload, nil)
	if err != nil || len(batch) != 2 || batch[0].Subscription != subscriptions[0] || batch[1].Subscription != subscriptions[1] ||
		batch[0].Result == nil || batch[0].Error != nil || batch[1].Result != nil || !pushnotifications.Gone(batch[1].Error) {
		t.Fatal("batch did not preserve order and distinguish success from a removable subscription")
	}
	hosted := new(hostedFixture)
	if err := pushnotifications.SetProvider(registry, hosted); err != nil {
		t.Fatal(err)
	}
	if key, err := pushnotifications.FetchPublicKeyForApp(ctx, registry); err != nil || key != "go-hosted-public" {
		t.Fatal("fetch did not use the hosted provider's explicit capability")
	}
}
