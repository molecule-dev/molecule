// Package paymentmethod stores owner-scoped, provider-confirmed saved cards.
package paymentmethod

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const methods = "payment_methods"
const customers = "payment_method_customers"
const ProviderName = "stripe"
const setupIntentWindow = 5 * time.Minute

var (
	ErrUnauthorized     = errors.New("payment methods: authentication required")
	ErrNotFound         = errors.New("payment methods: saved method not found")
	ErrSetupUnavailable = errors.New("payment methods: setup provider is not configured")
	ErrCustomerMismatch = errors.New("payment methods: provider record belongs to a different customer")
)

var lastFour = regexp.MustCompile(`^[0-9]{4}$`)

type Method struct {
	ID                      string `json:"id"`
	UserID                  string `json:"userId"`
	Provider                string `json:"provider"`
	ProviderCustomerID      string `json:"providerCustomerId"`
	ProviderPaymentMethodID string `json:"providerPaymentMethodId"`
	Last4                   string `json:"last4"`
	Brand                   string `json:"brand"`
	ExpMonth                int64  `json:"expMonth"`
	ExpYear                 int64  `json:"expYear"`
	IsDefault               bool   `json:"isDefault"`
	CreatedAt               string `json:"createdAt"`
}

type Setup struct {
	ID           string `json:"id"`
	CustomerID   string `json:"customerId"`
	ClientSecret string `json:"clientSecret"`
	Provider     string `json:"provider"`
}

type Service struct {
	store    database.TransactionalDataStore
	provider payments.MethodProvider
	clock    func() time.Time
}

// SecretDefinitions describes the saved-card provider configuration for an app.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key:         "STRIPE_SECRET_KEY",
		Description: "Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production.",
		HelpURL:     "https://dashboard.stripe.com/apikeys",
		Required:    &required,
		Example:     "sk_test_...",
	}}
}

func New(store database.TransactionalDataStore, provider payments.MethodProvider, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, provider: provider, clock: clock}
}

func (s *Service) CreateSetup(ctx context.Context, user string) (Setup, error) {
	if user == "" {
		return Setup{}, ErrUnauthorized
	}
	if s.provider == nil {
		return Setup{}, ErrSetupUnavailable
	}
	meta := map[string]string{"go-user-id": "go-" + user}
	var intent payments.SetupIntent
	err := s.owned(ctx, user, func(ctx context.Context, tx database.DataStore) error {
		where := []database.Condition{equal("userId", user), equal("provider", ProviderName)}
		bound, err := tx.FindOne(ctx, customers, where)
		if err != nil {
			return err
		}
		customer := text(bound["customerId"])
		if bound == nil {
			customer, err = s.legacyCustomer(ctx, tx, user, where)
			if err != nil {
				return err
			}
		}
		call, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()
		if customer == "" {
			customer, err = s.provider.CreateCustomer(call, payments.CustomerInput{Metadata: meta, IdempotencyKey: "go-card-customer-" + user})
			if err != nil {
				return err
			}
			if !resourcewire.ReferenceSegment(customer) {
				return errors.New("payment methods: provider omitted customer identity")
			}
		}
		window := s.clock().Truncate(setupIntentWindow).Unix() / int64(setupIntentWindow/time.Second)
		key := sha256.Sum256([]byte("payment-method-intent:" + user + ":" + strconv.FormatInt(window, 10)))
		intent, err = s.provider.CreateSetup(call, payments.SetupInput{CustomerID: customer, Metadata: meta, IdempotencyKey: "go-card-setup-" + hex.EncodeToString(key[:])})
		if err != nil {
			return err
		}
		if intent.CustomerID != customer || intent.ID == "" || intent.ClientSecret == "" {
			return payments.ErrInvalidSetup
		}
		if bound != nil {
			return nil
		}
		binding := database.Record{"userId": user, "provider": ProviderName, "customerId": customer}
		if inspector, ok := tx.(database.SchemaInspector); ok {
			columns, err := inspector.TableColumns(ctx, customers)
			if err != nil {
				return err
			}
			// Older Go databases required these fields on the customer binding.
			if slices.Contains(columns, "id") {
				binding["id"] = uuid.New()
			}
			if slices.Contains(columns, "createdAt") {
				binding["createdAt"] = s.clock().UTC()
			}
		}
		_, err = tx.Create(ctx, customers, binding)
		return err
	})
	if err != nil {
		return Setup{}, err
	}
	return Setup{ID: intent.ID, CustomerID: intent.CustomerID, ClientSecret: intent.ClientSecret, Provider: ProviderName}, nil
}

// Attach records a card after the app has confirmed setup with its provider.
// A provider-confirmed customer must match the account's established billing identity.
func (s *Service) Attach(ctx context.Context, user, providerMethod string) (Method, error) {
	if user == "" {
		return Method{}, ErrUnauthorized
	}
	if s.provider == nil {
		return Method{}, payments.ErrProviderConfig
	}
	if !resourcewire.ReferenceSegment(providerMethod) {
		return Method{}, ErrNotFound
	}
	var result Method
	err := s.owned(ctx, user, func(ctx context.Context, tx database.DataStore) error {
		customer, err := s.customer(ctx, tx, user)
		if err != nil {
			return err
		}
		if customer == "" {
			return ErrCustomerMismatch
		}
		call, cancel := context.WithTimeout(ctx, 8*time.Second)
		card, err := s.provider.Card(call, providerMethod)
		cancel()
		if err != nil {
			return err
		}
		if card.ID != providerMethod || card.CustomerID != customer {
			return ErrCustomerMismatch
		}
		if !lastFour.MatchString(card.Last4) || !resourcewire.ReferenceSegment(card.Brand) || card.ExpMonth < 1 || card.ExpMonth > 12 || card.ExpYear < 1 || card.ExpYear > 9999 {
			return errors.New("payment methods: invalid provider card details")
		}
		saved, err := tx.FindOne(ctx, methods, []database.Condition{equal("providerPaymentMethodId", providerMethod)})
		if err != nil {
			return err
		}
		if saved != nil {
			result = fromRecord(saved)
			if result.UserID != user || result.Provider != ProviderName {
				return ErrCustomerMismatch
			}
			if result.ProviderCustomerID != "" && result.ProviderCustomerID != customer {
				return ErrCustomerMismatch
			}
			if result.ProviderCustomerID == "" {
				updated, err := tx.UpdateByID(ctx, methods, result.ID, database.Record{"providerCustomerId": customer})
				if err != nil {
					return err
				}
				result = fromRecord(updated.Data)
			}
			return nil
		}
		existing, err := tx.Count(ctx, methods, []database.Condition{equal("userId", user)})
		if err != nil {
			return err
		}
		row, err := tx.Create(ctx, methods, database.Record{"id": uuid.New(), "userId": user, "provider": ProviderName,
			"providerCustomerId": customer, "providerPaymentMethodId": providerMethod, "last4": card.Last4, "brand": card.Brand,
			"expMonth": card.ExpMonth, "expYear": card.ExpYear, "isDefault": existing == 0, "createdAt": s.clock().UTC()})
		result = fromRecord(row.Data)
		return err
	})
	return result, err
}

func (s *Service) List(ctx context.Context, user string) ([]Method, error) {
	if user == "" {
		return nil, ErrUnauthorized
	}
	rows, err := s.store.FindMany(ctx, methods, database.FindOptions{Where: []database.Condition{equal("userId", user)},
		Order: []database.Order{{Field: "createdAt", Descending: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	out := make([]Method, 0, len(rows))
	for _, row := range rows {
		out = append(out, fromRecord(row))
	}
	return out, nil
}

func (s *Service) Read(ctx context.Context, user, id string) (Method, error) {
	return read(ctx, s.store, user, id)
}

func read(ctx context.Context, store database.DataStore, user, id string) (Method, error) {
	if user == "" {
		return Method{}, ErrUnauthorized
	}
	digits := strings.TrimPrefix(strings.TrimPrefix(id, "urn:uuid:"), "uuid:")
	digits = strings.ReplaceAll(strings.Trim(digits, "{}"), "-", "")
	var identifier [16]byte
	if len(digits) != 32 {
		return Method{}, ErrNotFound
	}
	if _, err := hex.Decode(identifier[:], []byte(digits)); err != nil {
		return Method{}, ErrNotFound
	}
	normalized := uuid.Format(identifier)
	lookup := normalized
	if uuid.ValidStored(id) {
		lookup = id
	}
	row, err := store.FindOne(ctx, methods, []database.Condition{equal("userId", user), equal("id", lookup)})
	if err == nil && row == nil && lookup != normalized {
		row, err = store.FindOne(ctx, methods, []database.Condition{equal("userId", user), equal("id", normalized)})
	}
	if err != nil {
		return Method{}, err
	}
	if row == nil {
		return Method{}, ErrNotFound
	}
	return fromRecord(row), nil
}

func (s *Service) SetDefault(ctx context.Context, user, id string) (Method, error) {
	var out Method
	err := s.owned(ctx, user, func(ctx context.Context, tx database.DataStore) error {
		current, err := read(ctx, tx, user, id)
		if err != nil {
			return err
		}
		if current.IsDefault {
			out = current
			return nil
		}
		if _, err := tx.UpdateMany(ctx, methods, []database.Condition{equal("userId", user), equal("isDefault", true)},
			database.Record{"isDefault": false}); err != nil {
			return err
		}
		changed, err := tx.UpdateMany(ctx, methods, []database.Condition{equal("userId", user), equal("id", current.ID)}, database.Record{"isDefault": true})
		if err != nil {
			return err
		}
		if changed.Affected != 1 {
			return ErrNotFound
		}
		current.IsDefault = true
		out = current
		return nil
	})
	return out, err
}

func (s *Service) Delete(ctx context.Context, user, id string) error {
	return s.owned(ctx, user, func(ctx context.Context, tx database.DataStore) error {
		item, err := read(ctx, tx, user, id)
		if err != nil {
			return err
		}
		if item.Provider == ProviderName && s.provider != nil {
			customer, err := s.customer(ctx, tx, user)
			if err != nil {
				return err
			}
			if customer != "" {
				call, cancel := context.WithTimeout(ctx, 8*time.Second)
				card, err := s.provider.Card(call, item.ProviderPaymentMethodID)
				if err == nil && card.CustomerID == customer && card.ID == item.ProviderPaymentMethodID {
					// The resource's contract still removes the local record after a provider failure.
					_ = s.provider.DetachCard(call, card.ID)
				}
				cancel()
			}
		}
		deleted, err := tx.DeleteMany(ctx, methods, []database.Condition{equal("userId", user), equal("id", item.ID)})
		if err != nil {
			return err
		}
		if deleted.Affected != 1 {
			return ErrNotFound
		}
		return nil
	})
}

func (s *Service) owned(ctx context.Context, user string, fn func(context.Context, database.DataStore) error) error {
	if user == "" {
		return ErrUnauthorized
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if locker, ok := tx.(database.TransactionKeyLocker); ok {
			// Published PostgreSQL handlers serialize the same owner on this key.
			if _, err := locker.LockKey(ctx, "payment-methods:"+user); err != nil {
				return err
			}
		}
		found, err := resourcewire.LockOwner(ctx, tx, user)
		if err != nil {
			return err
		}
		if !found {
			return ErrUnauthorized
		}
		return fn(ctx, tx)
	})
}

func (s *Service) customer(ctx context.Context, store database.DataStore, user string) (string, error) {
	where := []database.Condition{equal("userId", user), equal("provider", ProviderName)}
	binding, err := store.FindOne(ctx, customers, where)
	if err != nil || binding != nil {
		return text(binding["customerId"]), err
	}
	return s.legacyCustomer(ctx, store, user, where)
}

func (s *Service) legacyCustomer(ctx context.Context, store database.DataStore, user string, where []database.Condition) (string, error) {
	legacy, err := store.FindMany(ctx, methods, database.FindOptions{Where: append(where,
		database.Condition{Field: "providerCustomerId", Operator: database.NotEqual, Value: ""}),
		Order: []database.Order{{Field: "createdAt"}, {Field: "id"}}})
	if err != nil || len(legacy) == 0 {
		return "", err
	}
	customer := text(legacy[0]["providerCustomerId"])
	for _, row := range legacy[1:] {
		if text(row["providerCustomerId"]) != customer {
			return "", ErrCustomerMismatch
		}
	}
	foreignOwner := []database.Condition{equal("provider", ProviderName), {Field: "userId", Operator: database.NotEqual, Value: user}}
	if row, err := store.FindOne(ctx, customers, append(foreignOwner, equal("customerId", customer))); err != nil || row != nil {
		return "", customerError(err)
	}
	if row, err := store.FindOne(ctx, methods, append(foreignOwner, equal("providerCustomerId", customer))); err != nil || row != nil {
		return "", customerError(err)
	}
	return customer, nil
}

func customerError(err error) error {
	if err != nil {
		return err
	}
	return ErrCustomerMismatch
}

func fromRecord(row database.Record) Method {
	return Method{ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["userId"]), Provider: text(row["provider"]),
		ProviderCustomerID: text(row["providerCustomerId"]), ProviderPaymentMethodID: text(row["providerPaymentMethodId"]),
		Last4: text(row["last4"]), Brand: text(row["brand"]), ExpMonth: integer(row["expMonth"]), ExpYear: integer(row["expYear"]),
		IsDefault: resourcewire.Bool(row["isDefault"]), CreatedAt: resourcewire.Time(row["createdAt"])}
}

func text(value any) string { str, _ := value.(string); return str }

func integer(value any) int64 {
	switch number := value.(type) {
	case int64:
		return number
	case int32:
		return int64(number)
	default:
		return 0
	}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
