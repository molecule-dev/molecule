package stripe

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/stripewire"
)

type ConnectedAccountType string

const (
	StandardAccount ConnectedAccountType = "standard"
	ExpressAccount  ConnectedAccountType = "express"
	CustomAccount   ConnectedAccountType = "custom"
)

type BusinessProfile struct {
	Name, URL, ProductDescription, SupportEmail, SupportPhone, MCC string
}

type ConnectedAccountInput struct {
	Type           ConnectedAccountType
	Country, Email string
	Profile        *BusinessProfile
	Metadata       map[string]string
	IdempotencyKey string
}

type AccountLinkType string

const (
	AccountOnboarding AccountLinkType = "account_onboarding"
	AccountUpdate     AccountLinkType = "account_update"
)

type AccountLinkInput struct {
	AccountID, ReturnURL, RefreshURL string
	Type                             AccountLinkType
	IdempotencyKey                   string
}

type AccountLink struct {
	URL       string `json:"url"`
	ExpiresAt int64  `json:"expiresAt"`
}

func (AccountLink) String() string     { return "Stripe account link" }
func (a AccountLink) GoString() string { return a.String() }

type AccountStatus struct {
	ID                  string               `json:"id"`
	ChargesEnabled      bool                 `json:"chargesEnabled"`
	PayoutsEnabled      bool                 `json:"payoutsEnabled"`
	RequirementsCurrent bool                 `json:"requirementsCurrent"`
	Type                ConnectedAccountType `json:"type,omitempty"`
	CurrentlyDue        []string             `json:"currentlyDue"`
}

type TransferInput struct {
	Amount                                          int64
	Currency, Destination, SourceTransaction, Group string
	Metadata                                        map[string]string
	IdempotencyKey                                  string
}

type Transfer struct {
	ID            string `json:"id"`
	Amount        int64  `json:"amount"`
	Currency      string `json:"currency"`
	Destination   string `json:"destination"`
	TransferGroup string `json:"transferGroup,omitempty"`
}

type PayoutInput struct {
	AccountID      string
	Amount         int64
	Currency       string
	Method         string
	Metadata       map[string]string
	IdempotencyKey string
}

type Payout struct {
	ID          string `json:"id"`
	Amount      int64  `json:"amount"`
	Currency    string `json:"currency"`
	Status      string `json:"status"`
	ArrivalDate int64  `json:"arrivalDate"`
}

type accountWire struct {
	ID             string               `json:"id"`
	Type           ConnectedAccountType `json:"type"`
	ChargesEnabled bool                 `json:"charges_enabled"`
	PayoutsEnabled bool                 `json:"payouts_enabled"`
	Requirements   struct {
		CurrentlyDue []string `json:"currently_due"`
	} `json:"requirements"`
}

var countryCode = regexp.MustCompile(`^[A-Za-z]{2}$`)
var currencyCode = regexp.MustCompile(`^[A-Za-z]{3}$`)

func (p *Provider) CreateConnectedAccount(ctx context.Context, input ConnectedAccountInput) (string, error) {
	if input.Type != StandardAccount && input.Type != ExpressAccount && input.Type != CustomAccount ||
		input.Country != "" && !countryCode.MatchString(input.Country) {
		return "", errors.New("stripe connect: invalid account type or country")
	}
	if err := validateMetadata(input.Metadata); err != nil {
		return "", err
	}
	form := url.Values{"type": {string(input.Type)}}
	setValue(form, "country", strings.ToUpper(input.Country))
	setValue(form, "email", input.Email)
	if profile := input.Profile; profile != nil {
		if profile.URL != "" && !validReturnURL(profile.URL) {
			return "", errors.New("stripe connect: invalid business profile URL")
		}
		setValue(form, "business_profile[name]", profile.Name)
		setValue(form, "business_profile[url]", profile.URL)
		setValue(form, "business_profile[product_description]", profile.ProductDescription)
		setValue(form, "business_profile[support_email]", profile.SupportEmail)
		setValue(form, "business_profile[support_phone]", profile.SupportPhone)
		setValue(form, "business_profile[mcc]", profile.MCC)
	}
	metadata(form, "metadata", input.Metadata)
	result, err := stripeRequest[accountWire](ctx, p, http.MethodPost, "/v1/accounts", "", input.IdempotencyKey, form)
	if err != nil {
		return "", err
	}
	if !id(result.ID, "acct_") {
		return "", errors.New("stripe connect: account response is missing its ID")
	}
	return result.ID, nil
}

func (p *Provider) CreateAccountLink(ctx context.Context, input AccountLinkInput) (AccountLink, error) {
	if !id(input.AccountID, "acct_") || !validReturnURL(input.ReturnURL) || !validReturnURL(input.RefreshURL) ||
		input.Type != AccountOnboarding && input.Type != AccountUpdate {
		return AccountLink{}, errors.New("stripe connect: invalid account link request")
	}
	form := url.Values{"account": {input.AccountID}, "return_url": {input.ReturnURL}, "refresh_url": {input.RefreshURL}, "type": {string(input.Type)}}
	result, err := stripeRequest[struct {
		URL       string `json:"url"`
		ExpiresAt int64  `json:"expires_at"`
	}](ctx, p, http.MethodPost, "/v1/account_links", "", input.IdempotencyKey, form)
	if err != nil {
		return AccountLink{}, err
	}
	if !validReturnURL(result.URL) || result.ExpiresAt <= 0 {
		return AccountLink{}, errors.New("stripe connect: account link response is incomplete")
	}
	return AccountLink{URL: result.URL, ExpiresAt: result.ExpiresAt}, nil
}

func (p *Provider) GetAccountStatus(ctx context.Context, account string) (AccountStatus, error) {
	if !id(account, "acct_") {
		return AccountStatus{}, errors.New("stripe connect: invalid connected account ID")
	}
	result, err := stripeRequest[accountWire](ctx, p, http.MethodGet, "/v1/accounts/"+account, "", "", nil)
	if err != nil {
		return AccountStatus{}, err
	}
	if result.ID != account {
		return AccountStatus{}, errors.New("stripe connect: account response scope mismatch")
	}
	due := append([]string{}, result.Requirements.CurrentlyDue...)
	return AccountStatus{ID: account, ChargesEnabled: result.ChargesEnabled, PayoutsEnabled: result.PayoutsEnabled,
		RequirementsCurrent: len(due) == 0, Type: result.Type, CurrentlyDue: due}, nil
}

// CreateTransfer moves platform funds to a connected account with a caller-owned retry key.
func (p *Provider) CreateTransfer(ctx context.Context, input TransferInput) (Transfer, error) {
	if input.Amount <= 0 || !currencyCode.MatchString(input.Currency) || !id(input.Destination, "acct_") ||
		input.SourceTransaction != "" && !id(input.SourceTransaction, "ch_") || input.IdempotencyKey == "" {
		return Transfer{}, errors.New("stripe connect: transfer needs a destination, positive amount, currency and idempotency key")
	}
	if err := validateMetadata(input.Metadata); err != nil {
		return Transfer{}, err
	}
	currency := strings.ToLower(input.Currency)
	form := url.Values{"amount": {strconv.FormatInt(input.Amount, 10)}, "currency": {currency}, "destination": {input.Destination}}
	setValue(form, "source_transaction", input.SourceTransaction)
	setValue(form, "transfer_group", input.Group)
	metadata(form, "metadata", input.Metadata)
	result, err := stripeRequest[struct {
		ID          string          `json:"id"`
		Amount      int64           `json:"amount"`
		Currency    string          `json:"currency"`
		Destination json.RawMessage `json:"destination"`
		Group       string          `json:"transfer_group"`
	}](ctx, p, http.MethodPost, "/v1/transfers", "", input.IdempotencyKey, form)
	if err != nil {
		return Transfer{}, err
	}
	destination := expandedID(result.Destination)
	if !id(result.ID, "tr_") || result.Amount != input.Amount || result.Currency != currency || destination != input.Destination {
		return Transfer{}, errors.New("stripe connect: transfer response scope mismatch")
	}
	return Transfer{ID: result.ID, Amount: result.Amount, Currency: result.Currency, Destination: destination, TransferGroup: result.Group}, nil
}

// CreatePayout scopes the request to the explicit connected account and retry key.
func (p *Provider) CreatePayout(ctx context.Context, input PayoutInput) (Payout, error) {
	if !id(input.AccountID, "acct_") || input.Amount <= 0 || !currencyCode.MatchString(input.Currency) ||
		input.Method != "" && input.Method != "standard" && input.Method != "instant" || input.IdempotencyKey == "" {
		return Payout{}, errors.New("stripe connect: payout needs an account, positive amount, currency and idempotency key")
	}
	if err := validateMetadata(input.Metadata); err != nil {
		return Payout{}, err
	}
	currency := strings.ToLower(input.Currency)
	form := url.Values{"amount": {strconv.FormatInt(input.Amount, 10)}, "currency": {currency}}
	setValue(form, "method", input.Method)
	metadata(form, "metadata", input.Metadata)
	result, err := stripeRequest[struct {
		ID          string `json:"id"`
		Amount      int64  `json:"amount"`
		Currency    string `json:"currency"`
		Status      string `json:"status"`
		ArrivalDate int64  `json:"arrival_date"`
	}](ctx, p, http.MethodPost, "/v1/payouts", input.AccountID, input.IdempotencyKey, form)
	if err != nil {
		return Payout{}, err
	}
	if !id(result.ID, "po_") || result.Amount != input.Amount || result.Currency != currency || result.Status == "" {
		return Payout{}, errors.New("stripe connect: payout response scope mismatch")
	}
	return Payout(result), nil
}

func setValue(form url.Values, field, value string) {
	if value != "" {
		form.Set(field, value)
	}
}

type ConnectWebhook struct {
	ID         string          `json:"id"`
	Type       string          `json:"type"`
	RawType    string          `json:"rawType"`
	ResourceID string          `json:"resourceId,omitempty"`
	AccountID  string          `json:"accountId,omitempty"`
	Data       json.RawMessage `json:"data"`
}

func (ConnectWebhook) String() string         { return "Stripe Connect webhook" }
func (event ConnectWebhook) GoString() string { return event.String() }

// VerifyConnectWebhook derives account scope from the signed Stripe event.
func (p *Provider) VerifyConnectWebhook(headers http.Header, payload []byte, now time.Time) (ConnectWebhook, error) {
	signatures := stripewire.HeaderValues(headers, "Stripe-Signature")
	if len(signatures) != 1 {
		return ConnectWebhook{}, payments.ErrInvalidSignature
	}
	secret := p.connectWebhook
	if secret == "" {
		secret = p.webhook
	}
	verified, err := verifyWebhook(payload, signatures[0], secret, now)
	if err != nil {
		return ConnectWebhook{}, err
	}
	var event struct {
		Account string `json:"account"`
	}
	var item struct {
		ID      string `json:"id"`
		Account string `json:"account"`
	}
	if !id(verified.ID, "evt_") || json.Unmarshal(payload, &event) != nil || len(verified.Data) == 0 ||
		verified.Data[0] != '{' || json.Unmarshal(verified.Data, &item) != nil {
		return ConnectWebhook{}, errors.New("stripe connect: invalid webhook resource")
	}
	account := event.Account
	if account == "" {
		account = item.Account
	}
	if account == "" && verified.Type == "account.updated" {
		account = item.ID
	}
	if account != "" && !id(account, "acct_") || item.Account != "" && item.Account != account ||
		verified.Type == "account.updated" && item.ID != account {
		return ConnectWebhook{}, errors.New("stripe connect: invalid signed webhook account scope")
	}
	if values := stripewire.HeaderValues(headers, "Stripe-Account"); len(values) > 1 || len(values) == 1 && values[0] != account {
		return ConnectWebhook{}, errors.New("stripe connect: webhook account header differs from its signed scope")
	}
	category := "unknown"
	switch verified.Type {
	case "account.updated", "payout.created", "transfer.created", "application_fee.refunded":
		category = verified.Type
	}
	return ConnectWebhook{ID: verified.ID, Type: category, RawType: verified.Type, ResourceID: item.ID, AccountID: account, Data: verified.Data}, nil
}
