package stripe

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
)

type UsageOverageInput struct {
	CustomerID, PriceID, SubscriptionID string
	AmountCents                         int64
	Currency, Description               string
	Metadata                            map[string]string
	IdempotencyKey                      string
}

type UsageOverage struct {
	ID          string `json:"id"`
	AmountCents int64  `json:"amountCents"`
}

// ReportUsageOverage adds an invoice item using a stable retry key.
func (p *Provider) ReportUsageOverage(ctx context.Context, input UsageOverageInput) (UsageOverage, error) {
	currency, err := chargeCurrency(input.Currency)
	if err != nil || input.AmountCents <= 0 || !id(input.CustomerID, "cus_") || !id(input.PriceID, "price_") || input.IdempotencyKey == "" {
		return UsageOverage{}, errors.New("stripe: overage needs an amount, customer, price, currency and idempotency key")
	}
	values := map[string]string{}
	maps.Copy(values, input.Metadata)
	values["overagePriceId"] = input.PriceID
	if err := validateMetadata(values); err != nil {
		return UsageOverage{}, err
	}
	if input.SubscriptionID != "" {
		if _, err := p.ownedSubscription(ctx, input.SubscriptionID, input.CustomerID); err != nil {
			return UsageOverage{}, err
		}
	}
	form := url.Values{"customer": {input.CustomerID}, "amount": {strconv.FormatInt(input.AmountCents, 10)}, "currency": {currency}}
	setValue(form, "subscription", input.SubscriptionID)
	setValue(form, "description", input.Description)
	metadata(form, "metadata", values)
	row, err := stripeRequest[struct {
		ID       string          `json:"id"`
		Customer json.RawMessage `json:"customer"`
		Amount   int64           `json:"amount"`
	}](ctx, p, http.MethodPost, "/v1/invoiceitems", "", input.IdempotencyKey, form)
	if err != nil {
		return UsageOverage{}, err
	}
	if !id(row.ID, "ii_") || row.Amount != input.AmountCents || expandedID(row.Customer) != input.CustomerID {
		return UsageOverage{}, payments.ErrInvalidProof
	}
	return UsageOverage{ID: row.ID, AmountCents: row.Amount}, nil
}

type OffSessionInput struct {
	CustomerID, PaymentMethodID string
	AmountCents                 int64
	Currency, Description       string
	Metadata                    map[string]string
	IdempotencyKey              string
}

type OffSessionStatus string

const (
	OffSessionSucceeded      OffSessionStatus = "succeeded"
	OffSessionRequiresAction OffSessionStatus = "requires_action"
	OffSessionFailed         OffSessionStatus = "failed"
)

type OffSessionCharge struct {
	ID             *string          `json:"id"`
	Status         OffSessionStatus `json:"status"`
	AmountCents    int64            `json:"amountCents"`
	DeclineCode    string           `json:"declineCode,omitempty"`
	FailureMessage string           `json:"failureMessage,omitempty"`
}

type paymentIntentWire struct {
	ID, Status, Currency string
	Customer             json.RawMessage `json:"customer"`
	AmountReceived       int64           `json:"amount_received"`
	LastPaymentError     struct {
		DeclineCode string `json:"decline_code"`
	} `json:"last_payment_error"`
}

// ChargeOffSession confirms a saved card payment for the verified Stripe customer.
func (p *Provider) ChargeOffSession(ctx context.Context, input OffSessionInput) (OffSessionCharge, error) {
	currency, err := chargeCurrency(input.Currency)
	if err != nil || input.AmountCents <= 0 || !id(input.CustomerID, "cus_") || input.IdempotencyKey == "" {
		return OffSessionCharge{}, errors.New("stripe: off-session charge needs an amount, customer, currency and idempotency key")
	}
	if err := validateMetadata(input.Metadata); err != nil {
		return OffSessionCharge{}, err
	}
	method, err := p.savedCard(ctx, input.CustomerID, input.PaymentMethodID)
	if err != nil {
		return OffSessionCharge{}, err
	}
	if method == "" {
		return OffSessionCharge{Status: OffSessionFailed, FailureMessage: "No saved card on file for this customer."}, nil
	}
	form := url.Values{
		"customer": {input.CustomerID}, "payment_method": {method}, "amount": {strconv.FormatInt(input.AmountCents, 10)},
		"currency": {currency}, "off_session": {"true"}, "confirm": {"true"},
		"automatic_payment_methods[enabled]": {"true"}, "automatic_payment_methods[allow_redirects]": {"never"},
	}
	setValue(form, "description", input.Description)
	metadata(form, "metadata", input.Metadata)
	intent, response, err := stripeResponse[paymentIntentWire](ctx, p, http.MethodPost, "/v1/payment_intents", "", input.IdempotencyKey, form)
	if err != nil {
		return cardFailure(response, input.CustomerID, err)
	}
	if !id(intent.ID, "pi_") || expandedID(intent.Customer) != input.CustomerID || intent.Currency != currency {
		return OffSessionCharge{}, payments.ErrInvalidProof
	}
	if intent.Status == string(OffSessionSucceeded) {
		if intent.AmountReceived != input.AmountCents {
			return OffSessionCharge{}, payments.ErrInvalidProof
		}
		return OffSessionCharge{ID: &intent.ID, Status: OffSessionSucceeded, AmountCents: intent.AmountReceived}, nil
	}
	return declinedCharge(intent, intent.LastPaymentError.DeclineCode), nil
}

func chargeCurrency(value string) (string, error) {
	if value == "" {
		return "usd", nil
	}
	if !currencyCode.MatchString(value) {
		return "", errors.New("stripe: invalid currency")
	}
	return strings.ToLower(value), nil
}

func (p *Provider) savedCard(ctx context.Context, customer, method string) (string, error) {
	if method != "" {
		return p.ownedCard(ctx, customer, method)
	}
	row, err := stripeRequest[struct {
		ID              string `json:"id"`
		Deleted         bool   `json:"deleted"`
		InvoiceSettings struct {
			DefaultPaymentMethod json.RawMessage `json:"default_payment_method"`
		} `json:"invoice_settings"`
	}](ctx, p, http.MethodGet, "/v1/customers/"+customer, "", "", nil)
	if err == nil && (row.ID != customer || row.Deleted) {
		return "", payments.ErrInvalidProof
	}
	if method = expandedID(row.InvoiceSettings.DefaultPaymentMethod); err == nil && method != "" {
		verified, err := p.ownedCard(ctx, customer, method)
		if !errors.Is(err, payments.ErrMethodMissing) {
			return verified, err
		}
	}
	query := url.Values{"customer": {customer}, "type": {"card"}, "limit": {"1"}}
	list, err := stripeRequest[struct {
		Data []struct{ ID string } `json:"data"`
	}](ctx, p, http.MethodGet, "/v1/payment_methods?"+query.Encode(), "", "", nil)
	if err != nil || len(list.Data) == 0 {
		return "", err
	}
	return p.ownedCard(ctx, customer, list.Data[0].ID)
}

func (p *Provider) ownedCard(ctx context.Context, customer, method string) (string, error) {
	card, err := p.Card(ctx, method)
	if err != nil {
		return "", err
	}
	if card.CustomerID != customer {
		return "", payments.ErrInvalidProof
	}
	return card.ID, nil
}

func cardFailure(response httpclient.Response, customer string, original error) (OffSessionCharge, error) {
	if response.Status != http.StatusPaymentRequired {
		return OffSessionCharge{}, original
	}
	var result struct {
		Error struct {
			Type          string            `json:"type"`
			DeclineCode   string            `json:"decline_code"`
			PaymentIntent paymentIntentWire `json:"payment_intent"`
		} `json:"error"`
	}
	if json.Unmarshal(response.Body, &result) != nil || result.Error.Type != "card_error" {
		return OffSessionCharge{}, original
	}
	intent := result.Error.PaymentIntent
	if intent.ID != "" && (!id(intent.ID, "pi_") || expandedID(intent.Customer) != customer) {
		return OffSessionCharge{}, payments.ErrInvalidProof
	}
	return declinedCharge(intent, result.Error.DeclineCode), nil
}

var knownDeclineCode = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)

func declinedCharge(intent paymentIntentWire, code string) OffSessionCharge {
	result := OffSessionCharge{Status: OffSessionFailed}
	if intent.ID != "" {
		result.ID = &intent.ID
	}
	if intent.Status == string(OffSessionRequiresAction) {
		result.Status = OffSessionRequiresAction
		result.FailureMessage = "The saved card requires authentication."
	} else {
		result.FailureMessage = "The saved card payment did not settle."
	}
	if knownDeclineCode.MatchString(code) {
		result.DeclineCode = code
	}
	return result
}
