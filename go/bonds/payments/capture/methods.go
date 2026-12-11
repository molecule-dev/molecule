package capture

import (
	"context"
	"maps"
	"strings"

	"github.com/molecule-dev/molecule/go/core/payments"
)

var _ payments.MethodProvider = (*Provider)(nil)

func userMetadata(metadata map[string]string) string {
	if user := metadata["userId"]; user != "" {
		return user
	}
	return strings.TrimPrefix(metadata["go-user-id"], "go-")
}

func (p *Provider) CreateCustomer(ctx context.Context, input payments.CustomerInput) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	prior, hash, err := p.operation("customer", input.IdempotencyKey, input)
	if err != nil {
		return "", err
	}
	if prior != "" {
		return prior, nil
	}
	id := p.addCustomer(userMetadata(input.Metadata))
	p.remember("customer", input.IdempotencyKey, id, hash)
	p.log("createCustomer", id, "ok")
	return id, nil
}

func (p *Provider) setup(id string) *Setup {
	return find(p.ledger.records.Setups, id, func(input Setup) string { return input.ID })
}

func (p *Provider) card(id string) *PaymentMethod {
	return find(p.ledger.records.PaymentMethods, id, func(input PaymentMethod) string { return input.ID })
}

func setupResult(setup *Setup) payments.SetupIntent {
	return payments.SetupIntent{ID: setup.ID, CustomerID: setup.CustomerID, ClientSecret: setup.ID + "_secret_capture"}
}

func (p *Provider) CreateSetup(ctx context.Context, input payments.SetupInput) (payments.SetupIntent, error) {
	if err := ctx.Err(); err != nil {
		return payments.SetupIntent{}, err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	reference, outcome := input.CustomerID, "error"
	defer func() { p.log("createSetupIntent", reference, outcome) }()
	prior, hash, err := p.operation("setup", input.IdempotencyKey, input)
	if err != nil {
		return payments.SetupIntent{}, err
	}
	if prior != "" {
		reference, outcome = prior, "ok"
		return setupResult(p.setup(prior)), nil
	}
	customerID := input.CustomerID
	user := userMetadata(input.Metadata)
	if customerID == "" {
		customerID = p.addCustomer(user)
	} else {
		customer := p.customer(customerID)
		if customer == nil || user != "" && customer.UserID != "" && user != customer.UserID {
			return payments.SetupIntent{}, ErrNotFound
		}
	}
	setup := Setup{ID: p.ledger.next("seti"), CustomerID: customerID,
		Status: "requires_payment_method", Metadata: maps.Clone(input.Metadata), CreatedAt: p.now()}
	p.ledger.records.Setups = append(p.ledger.records.Setups, setup)
	p.remember("setup", input.IdempotencyKey, setup.ID, hash)
	reference, outcome = setup.ID, "ok"
	return setupResult(&setup), nil
}

func (p *Provider) ConfirmSetup(id string, card payments.Card) (PaymentMethod, error) {
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	setup := p.setup(id)
	if setup == nil {
		return PaymentMethod{}, ErrNotFound
	}
	if setup.Status != "requires_payment_method" {
		return PaymentMethod{}, ErrInvalidState
	}
	if card.Brand == "" {
		card.Brand = "visa"
	}
	if card.Last4 == "" {
		card.Last4 = "4242"
	}
	if card.ExpMonth == 0 {
		card.ExpMonth = 12
	}
	if card.ExpYear == 0 {
		card.ExpYear = int64(p.now().Year()) + 3
	}
	if len(card.Last4) != 4 || strings.Trim(card.Last4, "0123456789") != "" ||
		card.ExpMonth < 1 || card.ExpMonth > 12 || card.ExpYear < int64(p.now().Year()) || card.ExpYear > 9999 {
		return PaymentMethod{}, ErrInvalidState
	}
	card.ID, card.CustomerID = p.ledger.next("pm"), setup.CustomerID
	method := PaymentMethod{Card: card, CreatedAt: p.now()}
	p.ledger.records.PaymentMethods = append(p.ledger.records.PaymentMethods, method)
	setup.Status, setup.PaymentMethodID = "succeeded", card.ID
	p.log("confirmSetup", setup.ID, "ok")
	return method, nil
}

func (p *Provider) Card(ctx context.Context, id string) (payments.Card, error) {
	if err := ctx.Err(); err != nil {
		return payments.Card{}, err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	if card := p.card(id); card != nil {
		p.log("getPaymentMethod", id, "ok")
		return card.Card, nil
	}
	p.log("getPaymentMethod", id, "null")
	return payments.Card{}, payments.ErrMethodMissing
}

func (p *Provider) DetachCard(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	card := p.card(id)
	if card == nil || card.CustomerID == "" {
		p.log("detachPaymentMethod", id, "error")
		return payments.ErrMethodMissing
	}
	card.CustomerID = ""
	p.log("detachPaymentMethod", id, "ok")
	return nil
}
