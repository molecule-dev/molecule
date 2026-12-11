package order

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const maxAmount = MaxOrderCents
const orderTable = "orders"
const itemTable = "order_items"
const eventTable = "order_events"

var orderColumns = []string{"id", "userId", "status", "subtotal", "tax", "shipping", "discount", "total",
	"shippingAddress", "billingAddress", "paymentId", "notes", "createdAt", "updatedAt"}
var orderText = []string{"subtotal", "tax", "shipping", "discount", "total", "shippingAddress", "billingAddress"}
var itemColumns = []string{"id", "productId", "variantId", "name", "price", "quantity", "image"}

type Service struct {
	store    database.TransactionalDataStore
	price    PriceResolver
	terms    TermsResolver
	merchant MerchantAuthorizer
	policy   LifecyclePolicy
	clock    func() time.Time
}

func New(store database.TransactionalDataStore, price PriceResolver, terms TermsResolver, merchant MerchantAuthorizer, clock func() time.Time) (*Service, error) {
	if store == nil || price == nil {
		return nil, errors.New("order: transactional store and authoritative pricing are required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, price: price, terms: terms, merchant: merchant, clock: clock}, nil
}

// NewWithLifecyclePolicy supplies a policy with access to the persisted order.
func NewWithLifecyclePolicy(store database.TransactionalDataStore, price PriceResolver, terms TermsResolver, policy LifecyclePolicy, clock func() time.Time) (*Service, error) {
	service, err := New(store, price, terms, nil, clock)
	if err != nil {
		return nil, err
	}
	service.policy = policy
	return service, nil
}

func (s *Service) Create(ctx context.Context, buyer string, input CreateInput) (Order, error) {
	if buyer == "" {
		return Order{}, ErrUnauthorized
	}
	if len(input.Items) == 0 {
		return Order{}, ErrItemsRequired
	}
	for _, item := range input.Items {
		if !resourcewire.ReferenceSegment(item.ProductID) || !resourcewire.ReferenceSegment(item.Name) ||
			(item.VariantID != nil && !resourcewire.ReferenceSegment(*item.VariantID)) ||
			!validInputAmount(item.Price, false) || item.Quantity < 1 || item.Quantity > 2147483647 {
			return Order{}, ErrInvalidItem
		}
	}
	if !validInputAmount(input.Tax, true) || !validInputAmount(input.Shipping, true) || !validInputAmount(input.Discount, true) {
		return Order{}, ErrInvalidAmounts
	}
	shipping, err := resourcewire.JSONText(input.ShippingAddress, input.ShippingAddress == nil)
	if err != nil {
		return Order{}, err
	}
	billing, err := resourcewire.JSONText(input.BillingAddress, input.BillingAddress == nil)
	if err != nil {
		return Order{}, err
	}
	var result Order
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		items, unitPrices, subtotal, err := s.priceLines(ctx, tx, input.Items)
		if err != nil {
			return err
		}
		terms := Terms{}
		if s.terms != nil {
			terms, err = s.terms(ctx, tx, TermsInput{BuyerID: buyer, Subtotal: subtotal, Items: slices.Clone(items),
				ShippingAddress: input.ShippingAddress, BillingAddress: input.BillingAddress, PaymentReference: input.PaymentID})
			if err != nil {
				return err
			}
		}
		if terms.Tax < 0 || terms.Tax > maxAmount || terms.Shipping < 0 || terms.Shipping > maxAmount ||
			terms.Discount < 0 || terms.Discount > subtotal || (terms.PaymentID != nil && !resourcewire.ReferenceSegment(*terms.PaymentID)) {
			return ErrInvalidAmounts
		}
		total := subtotal - terms.Discount + terms.Tax + terms.Shipping
		if total > maxAmount {
			return ErrInvalidAmounts
		}
		id, now := uuid.New(), s.clock().UTC()
		row := database.Record{"id": id, "userId": buyer, "status": string(Pending), "createdAt": now, "updatedAt": now,
			"subtotal": resourcewire.Decimal(subtotal), "tax": resourcewire.Decimal(terms.Tax), "shipping": resourcewire.Decimal(terms.Shipping),
			"discount": resourcewire.Decimal(terms.Discount), "total": resourcewire.Decimal(total),
			"shippingAddress": shipping, "billingAddress": billing, "paymentId": terms.PaymentID, "notes": input.Notes}
		if _, err := tx.Create(ctx, orderTable, row); err != nil {
			return err
		}
		for index, item := range items {
			if _, err := tx.Create(ctx, itemTable, database.Record{"id": item.ID, "orderId": id, "productId": item.ProductID,
				"variantId": item.VariantID, "name": item.Name, "price": resourcewire.Decimal(unitPrices[index]),
				"quantity": item.Quantity, "image": item.Image, "position": index}); err != nil {
				return err
			}
		}
		if err := writeEvent(ctx, tx, id, Pending, nil, now); err != nil {
			return err
		}
		result, err = load(ctx, tx, id, buyer)
		return err
	})
	return result, err
}

func (s *Service) priceLines(ctx context.Context, tx database.DataStore, input []LineInput) ([]Item, []int64, int64, error) {
	var subtotal int64
	items := make([]Item, 0, len(input))
	prices := make([]int64, 0, len(input))
	type reference struct{ product, variant string }
	quotes := make(map[reference]Quote)
	for _, item := range input {
		key := reference{product: item.ProductID}
		if item.VariantID != nil {
			key.variant = *item.VariantID
		}
		quote, found := quotes[key]
		if !found {
			var err error
			quote, err = s.price(ctx, tx, item.ProductID, item.VariantID)
			if err != nil {
				return nil, nil, 0, err
			}
			quotes[key] = quote
		}
		if !resourcewire.ReferenceSegment(quote.Name) || quote.UnitHundredths < 0 || quote.UnitHundredths > (maxAmount-subtotal)/item.Quantity {
			return nil, nil, 0, ErrInvalidAmounts
		}
		subtotal += quote.UnitHundredths * item.Quantity
		prices = append(prices, quote.UnitHundredths)
		items = append(items, Item{ID: uuid.New(), ProductID: item.ProductID, VariantID: item.VariantID, Name: quote.Name,
			Price: wireAmount(quote.UnitHundredths), Quantity: item.Quantity, Image: quote.Image})
	}
	return items, prices, subtotal, nil
}

func (s *Service) List(ctx context.Context, buyer string, status Status, page, limit int) (Page, error) {
	if buyer == "" {
		return Page{}, ErrUnauthorized
	}
	page = min(21_474_836, max(1, page))
	if limit == 0 {
		limit = 20
	}
	limit = min(100, max(1, limit))
	query := []database.Condition{equal("userId", buyer)}
	if status != "" {
		query = append(query, equal("status", string(status)))
	}
	rows, err := s.store.FindMany(ctx, orderTable, database.FindOptions{Select: orderColumns, AsText: orderText, Where: query,
		Order: []database.Order{{Field: "createdAt", Descending: true}, {Field: "id"}}, Limit: &limit, Offset: (page - 1) * limit})
	if err != nil {
		return Page{}, err
	}
	total, err := s.store.Count(ctx, orderTable, query)
	if err != nil {
		return Page{}, err
	}
	result := Page{Data: make([]Order, 0, len(rows)), Total: total, Page: page, Limit: limit}
	for _, row := range rows {
		entry, err := assemble(ctx, s.store, row)
		if err != nil {
			return Page{}, err
		}
		result.Data = append(result.Data, entry)
	}
	return result, nil
}

func (s *Service) Read(ctx context.Context, buyer, id string) (Order, error) {
	if buyer == "" {
		return Order{}, ErrUnauthorized
	}
	return load(ctx, s.store, id, buyer)
}

func (s *Service) History(ctx context.Context, buyer, id string) ([]Event, error) {
	if buyer == "" {
		return nil, ErrUnauthorized
	}
	row, err := find(ctx, s.store, id)
	if err != nil {
		return nil, err
	}
	if resourcewire.ID(row["userId"]) != buyer {
		return nil, ErrForbidden
	}
	rows, err := s.store.FindMany(ctx, eventTable, database.FindOptions{Select: []string{"id", "orderId", "status", "metadata", "createdAt"},
		AsText: []string{"metadata"}, Where: []database.Condition{equal("orderId", id)},
		Order: []database.Order{{Field: "createdAt"}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Event, 0, len(rows))
	for _, row := range rows {
		metadata, _ := resourcewire.DecodeJSON[json.RawMessage](row["metadata"])
		if !bytes.HasPrefix(bytes.TrimSpace(metadata), []byte{'{'}) {
			metadata = nil
		}
		result = append(result, Event{ID: resourcewire.ID(row["id"]), OrderID: id, Status: Status(text(row["status"])),
			Metadata: metadata, CreatedAt: resourcewire.Time(row["createdAt"])})
	}
	return result, nil
}

func (s *Service) UpdateStatus(ctx context.Context, actor, id string, next Status, metadata map[string]any) (Order, error) {
	if _, known := transitions[next]; !known {
		return Order{}, ErrInvalidStatus
	}
	var result Order
	err := s.transition(ctx, actor, id, next, func(ctx context.Context, tx database.DataStore, row database.Record, now time.Time) error {
		if err := writeEvent(ctx, tx, id, next, metadata, now); err != nil {
			return err
		}
		row["status"], row["updatedAt"] = string(next), now
		var err error
		result, err = assemble(ctx, tx, row)
		return err
	})
	return result, err
}

func (s *Service) Refund(ctx context.Context, actor, id string, amount json.Number, reason string) (Refund, error) {
	var result Refund
	err := s.transition(ctx, actor, id, Refunded, func(ctx context.Context, tx database.DataStore, row database.Record, now time.Time) error {
		total, err := storedMoney(text(row["total"]))
		if err != nil {
			return err
		}
		refund := total
		if amount != "" {
			refund, err = OrderCents(string(amount))
		}
		if err != nil || refund <= 0 || refund > total {
			return ErrInvalidRefund
		}
		terms := map[string]any{"amount": wireAmount(refund)}
		if reason != "" {
			terms["reason"] = reason
		}
		if err := writeEvent(ctx, tx, id, Refunded, terms, now); err != nil {
			return err
		}
		result = Refund{OrderID: id, Status: Refunded, Amount: wireAmount(refund), RefundedAt: resourcewire.Time(now)}
		return nil
	})
	return result, err
}

func (s *Service) transition(ctx context.Context, actor, id string, next Status, finish func(context.Context, database.DataStore, database.Record, time.Time) error) error {
	if actor == "" {
		return ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		// Acquire the write lock before reading status so concurrent retries can
		// advance the state only once and cannot produce duplicate audit records.
		lock, err := tx.UpdateMany(ctx, orderTable, []database.Condition{equal("id", id)}, database.Record{"id": id})
		if err != nil {
			return err
		}
		if lock.Affected != 1 {
			return ErrNotFound
		}
		row, err := find(ctx, tx, id)
		if err != nil {
			return err
		}
		current, buyer := Status(text(row["status"])), resourcewire.ID(row["userId"])
		if current == Pending && next == Cancelled {
			if buyer != actor {
				return ErrForbidden
			}
		} else {
			allowed, authErr := s.authorizeMerchant(ctx, actor, id, buyer, row, next)
			if authErr != nil {
				return authErr
			}
			if !allowed {
				return ErrMerchant
			}
		}
		if !slices.Contains(transitions[current], next) {
			return &TransitionError{From: current, To: next}
		}
		now := s.clock().UTC()
		if previous, err := time.Parse(time.RFC3339Nano, resourcewire.Time(row["updatedAt"])); err == nil {
			if nextTime := previous.Add(time.Millisecond); now.Before(nextTime) {
				now = nextTime
			}
		}
		if _, err := tx.UpdateByID(ctx, orderTable, id, database.Record{"status": string(next), "updatedAt": now}); err != nil {
			return err
		}
		return finish(ctx, tx, row, now)
	})
}

func (s *Service) authorizeMerchant(ctx context.Context, actor, id, buyer string, row database.Record, next Status) (allowed bool, err error) {
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	defer func() {
		if recover() != nil {
			allowed = false
		}
	}()
	if s.policy != nil {
		snapshot, err := orderRow(row)
		if err != nil {
			return false, err
		}
		return s.policy(ctx, LifecycleChange{ActorID: actor, Order: snapshot, Next: next})
	}
	return s.merchant != nil && s.merchant(ctx, actor, id, buyer), nil
}

func writeEvent(ctx context.Context, tx database.DataStore, id string, status Status, metadata map[string]any, now time.Time) error {
	value, err := resourcewire.JSONText(metadata, metadata == nil)
	if err != nil {
		return err
	}
	_, err = tx.Create(ctx, eventTable, database.Record{"id": uuid.New(), "orderId": id,
		"status": string(status), "metadata": value, "createdAt": now})
	return err
}

func find(ctx context.Context, store database.DataStore, id string) (database.Record, error) {
	if !uuid.Valid(id) {
		return nil, ErrNotFound
	}
	limit := 1
	rows, err := store.FindMany(ctx, orderTable, database.FindOptions{Select: orderColumns, AsText: orderText,
		Where: []database.Condition{equal("id", id)}, Limit: &limit})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, ErrNotFound
	}
	return rows[0], nil
}

func load(ctx context.Context, store database.DataStore, id, buyer string) (Order, error) {
	row, err := find(ctx, store, id)
	if err != nil {
		return Order{}, err
	}
	if resourcewire.ID(row["userId"]) != buyer {
		return Order{}, ErrForbidden
	}
	return assemble(ctx, store, row)
}

func assemble(ctx context.Context, store database.DataStore, row database.Record) (Order, error) {
	snapshot, err := orderRow(row)
	if err != nil {
		return Order{}, err
	}
	out := Order{ID: snapshot.ID, UserID: snapshot.UserID, Status: snapshot.Status,
		PaymentID: nonempty(row["paymentId"]), Notes: nonempty(row["notes"]),
		CreatedAt: snapshot.CreatedAt, UpdatedAt: snapshot.UpdatedAt,
		Subtotal: wireAmount(snapshot.Subtotal), Tax: wireAmount(snapshot.Tax), Shipping: wireAmount(snapshot.Shipping),
		Discount: wireAmount(snapshot.Discount), Total: wireAmount(snapshot.Total)}
	out.ShippingAddress, _ = resourcewire.DecodeJSON[*Address](row["shippingAddress"])
	out.BillingAddress, _ = resourcewire.DecodeJSON[*Address](row["billingAddress"])
	rows, err := store.FindMany(ctx, itemTable, database.FindOptions{Select: itemColumns, AsText: []string{"price"},
		Where: []database.Condition{equal("orderId", out.ID)}, Order: []database.Order{{Field: "position"}, {Field: "id"}}})
	if err != nil {
		return Order{}, err
	}
	out.Items = make([]Item, 0, len(rows))
	for _, row := range rows {
		price, err := resourcewire.Hundredths(text(row["price"]))
		if err != nil {
			return Order{}, err
		}
		out.Items = append(out.Items, Item{ID: resourcewire.ID(row["id"]), ProductID: text(row["productId"]),
			VariantID: nonempty(row["variantId"]), Name: text(row["name"]), Price: wireAmount(price), Quantity: integer(row["quantity"]), Image: nonempty(row["image"])})
	}
	return out, nil
}

func orderRow(row database.Record) (OrderRow, error) {
	result := OrderRow{ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["userId"]), Status: Status(text(row["status"])),
		PaymentID: nullableText(row["paymentId"]), Notes: nullableText(row["notes"]),
		ShippingAddressJSON: nullableText(row["shippingAddress"]), BillingAddressJSON: nullableText(row["billingAddress"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	for _, field := range []struct {
		name   string
		target *int64
	}{
		{"subtotal", &result.Subtotal}, {"tax", &result.Tax}, {"shipping", &result.Shipping},
		{"discount", &result.Discount}, {"total", &result.Total},
	} {
		amount, err := storedMoney(text(row[field.name]))
		if err != nil {
			return OrderRow{}, err
		}
		*field.target = amount
	}
	return result, nil
}

func validInputAmount(amount json.RawMessage, optional bool) bool {
	trimmed := strings.TrimSpace(string(amount))
	if len(trimmed) == 0 || trimmed == "null" {
		return optional
	}
	_, err := OrderCents(trimmed)
	return err == nil
}

// OrderCents parses a nonnegative JSON number up to MaxOrderCents/100 and rounds
// half a cent up, matching the TypeScript orderCents helper.
func OrderCents(raw string) (int64, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) == 0 || len(raw) > 64 || raw[0] < '0' || raw[0] > '9' || !json.Valid([]byte(raw)) {
		return 0, ErrInvalidAmounts
	}
	if exponent := strings.IndexAny(raw, "eE"); exponent >= 0 {
		power, err := strconv.Atoi(raw[exponent+1:])
		if err != nil || power < -64 || power > 64 {
			return 0, ErrInvalidAmounts
		}
	}
	value, ok := new(big.Rat).SetString(raw)
	if !ok || value.Sign() < 0 {
		return 0, ErrInvalidAmounts
	}
	if value.Cmp(big.NewRat(MaxOrderCents, 100)) > 0 {
		return 0, ErrInvalidAmounts
	}
	value.Mul(value, big.NewRat(100, 1))
	value.Add(value, big.NewRat(1, 2))
	rounded := new(big.Int).Quo(value.Num(), value.Denom())
	if !rounded.IsInt64() {
		return 0, ErrInvalidAmounts
	}
	result := rounded.Int64()
	if result < 0 || result > MaxOrderCents {
		return 0, ErrInvalidAmounts
	}
	return result, nil
}

// ComputeSubtotal computes the total subtotal in hundredths for a slice of order items.
func ComputeSubtotal(items []Item) (int64, error) {
	var subtotal int64
	for _, item := range items {
		if item.Quantity < 1 || item.Quantity > 2147483647 {
			return 0, ErrInvalidItem
		}
		unit, err := OrderCents(strconv.FormatFloat(item.Price, 'f', -1, 64))
		if err != nil {
			return 0, ErrInvalidItem
		}
		if unit > (MaxOrderCents-subtotal)/item.Quantity {
			return 0, ErrInvalidAmounts
		}
		subtotal += unit * item.Quantity
	}
	return subtotal, nil
}

func wireAmount(amount int64) float64 { return float64(amount) / 100 }

func storedMoney(raw string) (int64, error) {
	abs, negative := strings.CutPrefix(raw, "-")
	value, err := resourcewire.Hundredths(abs)
	if negative {
		value = -value
	}
	return value, err
}

func text(value any) string { str, _ := value.(string); return str }

func nullableText(value any) *string {
	if str, ok := value.(string); ok {
		return &str
	}
	return nil
}

func nonempty(value any) *string {
	if str := text(value); str != "" {
		return &str
	}
	return nil
}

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

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
