package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/paymentmethod"
)

func TestPaymentMethodHTTPWithStripeSandbox(t *testing.T) {
	key := os.Getenv("STRIPE_SECRET_KEY")
	if os.Getenv("MOLECULE_TEST_STRIPE") != "1" || !strings.HasPrefix(key, "sk_test_") && !strings.HasPrefix(key, "rk_test_") {
		t.Skip("requires an explicitly enabled Stripe test-mode credential")
	}
	for _, dialect := range []string{"SQLite", "PostgreSQL"} {
		t.Run(dialect, func(t *testing.T) {
			var pool database.Pool
			var err error
			if dialect == "SQLite" {
				pool, err = sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-stripe-saved-card.sqlite"))
			} else {
				pool, err = postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
			}
			if err != nil {
				t.Fatal("could not open an isolated saved-card database")
			}
			t.Cleanup(func() { _ = pool.Close() })
			exerciseStripeSandboxCard(t, pool, key)
		})
	}
}

func exerciseStripeSandboxCard(t *testing.T, pool database.Pool, key string) {
	t.Helper()
	const endpoint = "https://api.stripe.com"
	provider, err := stripe.New(stripe.Config{APIKey: key, BaseURL: endpoint})
	if err != nil {
		t.Fatal("could not initialize the Stripe sandbox provider")
	}
	client := &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	type stripeObject struct {
		ID, Status, Customer string
		Method               string `json:"payment_method"`
		LiveMode             bool   `json:"livemode"`
	}
	run := "go-saved-card-" + strings.ToLower(rand.Text())
	callStripe := func(ctx context.Context, method, path, operation string, form url.Values) (stripeObject, error) {
		request, err := http.NewRequestWithContext(ctx, method, endpoint+path, strings.NewReader(form.Encode()))
		if err != nil {
			return stripeObject{}, err
		}
		request.Header.Set("Authorization", "Bearer "+key)
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		request.Header.Set("Idempotency-Key", run+"-"+operation)
		response, err := client.Do(request)
		if err != nil {
			return stripeObject{}, errors.New("sandbox request failed")
		}
		defer response.Body.Close()
		var object stripeObject
		if response.StatusCode < 200 || response.StatusCode >= 300 ||
			json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&object) != nil || object.LiveMode {
			return stripeObject{}, errors.New("sandbox operation was refused")
		}
		return object, nil
	}
	stamp := time.Now()
	fixture := newResourceFixture(t, Config{Database: pool, PaymentMethods: provider,
		Resources: []Resource{ResourceUser, ResourcePaymentMethod}, Clock: func() time.Time { return stamp }})
	ownerToken, owner := fixture.signup(run + "-owner")
	otherToken, other := fixture.signup(run + "-other")
	const path = "/api/me/payment-methods"
	response := fixture.call(201, http.MethodPost, path+"/setup-intent", ownerToken, "")
	var setup paymentmethod.Setup
	if json.Unmarshal(response.Body.Bytes(), &setup) != nil ||
		setup.ClientSecret == "" || !strings.HasPrefix(setup.CustomerID, "cus_") || !strings.HasPrefix(setup.ID, "seti_") {
		t.Fatalf("the API did not create the sandbox setup intent (HTTP %d)", response.Code)
	}
	confirmed, detached := false, false
	var methodID string
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if !confirmed {
			if _, err := callStripe(ctx, http.MethodPost, "/v1/setup_intents/"+setup.ID+"/cancel", "cancel", nil); err != nil {
				t.Error("could not cancel the sandbox setup intent")
			}
		}
		if methodID != "" && !detached {
			if err := provider.DetachCard(ctx, methodID); err != nil {
				t.Error("could not detach the sandbox card during cleanup")
			}
		}
		if _, err := callStripe(ctx, http.MethodDelete, "/v1/customers/"+setup.CustomerID, "delete", nil); err != nil {
			t.Error("could not remove the sandbox customer")
		}
	})
	var retry paymentmethod.Setup
	if json.Unmarshal(fixture.call(201, http.MethodPost, path+"/setup-intent", ownerToken, "").Body.Bytes(), &retry) != nil || retry != setup {
		t.Fatal("retrying the setup allocated a different Stripe intent")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	confirmation, err := callStripe(ctx, http.MethodPost, "/v1/setup_intents/"+setup.ID+"/confirm", "confirm",
		url.Values{"payment_method": {"pm_card_visa"}, "return_url": {"https://example.com/go-saved-card"}})
	confirmed = err == nil && confirmation.Status == "succeeded"
	if !confirmed || confirmation.Customer != setup.CustomerID || !strings.HasPrefix(confirmation.Method, "pm_") || confirmation.Method == "pm_card_visa" {
		t.Fatal("Stripe did not confirm the scoped test card for the resource owner")
	}
	methodID = confirmation.Method
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	service := paymentmethod.New(store, provider, nil)
	if _, err := service.Attach(ctx, other, methodID); !errors.Is(err, paymentmethod.ErrCustomerMismatch) {
		t.Fatal("another local account could attach the sandbox card")
	}
	card, err := service.Attach(ctx, owner, methodID)
	if err != nil || !card.IsDefault || card.Last4 != "4242" || card.ProviderCustomerID != setup.CustomerID {
		t.Fatal("the resource did not persist the masked, owner-bound sandbox card")
	}
	var methods []paymentmethod.Method
	if json.Unmarshal(fixture.call(200, http.MethodGet, path, ownerToken, "").Body.Bytes(), &methods) != nil ||
		len(methods) != 1 || methods[0].ID != card.ID {
		t.Fatal("the owner could not list the saved card")
	}
	fixture.call(404, http.MethodPut, path+"/"+card.ID+"/default", otherToken, "")
	fixture.call(200, http.MethodPut, path+"/"+strings.ReplaceAll(card.ID, "-", "")+"/default", ownerToken, "")
	fixture.call(204, http.MethodDelete, path+"/urn%3Auuid%3A"+card.ID, ownerToken, "")
	detached = true
	if remote, err := provider.Card(ctx, methodID); !errors.Is(err, payments.ErrMethodMissing) && (err != nil || remote.CustomerID != "") {
		t.Fatal("the saved-card deletion did not detach the sandbox payment method")
	}
	if body := strings.TrimSpace(fixture.call(200, http.MethodGet, path, ownerToken, "").Body.String()); body != "[]" {
		t.Fatal("the saved-card deletion did not clear the database row")
	}
}
