// Package cart manages owner-scoped carts with server-resolved prices.
package cart

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const maxUnitCents = 9_999_999_999
const maxTotalCents = 9_007_199_254_740_991

var (
	ErrCartNotFound    = errors.New("cart: cart not found")
	ErrItemNotFound    = errors.New("cart: item not found")
	ErrProductMissing  = errors.New("cart: product is unavailable")
	ErrItemRequired    = errors.New("cart: product and quantity are required")
	ErrInvalidQuantity = errors.New("cart: invalid quantity")
	ErrInvalidPrice    = errors.New("cart: invalid quote")
	ErrCouponRequired  = errors.New("cart: coupon code is required")
	ErrCouponMissing   = errors.New("cart: coupon is inactive or missing")
)

var itemColumns = []string{"id", "cartId", "productId", "variantId", "name", "price", "quantity", "image", "metadata", "createdAt"}

type Item struct {
	ID        string          `json:"id"`
	ProductID string          `json:"productId"`
	VariantID *string         `json:"variantId,omitempty"`
	Name      string          `json:"name"`
	Price     float64         `json:"price"`
	Quantity  int64           `json:"quantity"`
	Image     *string         `json:"image,omitempty"`
	Metadata  json.RawMessage `json:"metadata,omitempty"`
}

type AddInput struct {
	ProductID string          `json:"productId"`
	VariantID *string         `json:"variantId"`
	Quantity  *int64          `json:"quantity"`
	Metadata  json.RawMessage `json:"metadata"`
}

type Coupon struct {
	Code  string  `json:"code"`
	Type  string  `json:"type"`
	Value float64 `json:"value"`
}

type Cart struct {
	ID        string  `json:"id"`
	UserID    string  `json:"userId"`
	Items     []Item  `json:"items"`
	Coupon    *Coupon `json:"coupon,omitempty"`
	Subtotal  float64 `json:"subtotal"`
	Discount  float64 `json:"discount"`
	Tax       float64 `json:"tax"`
	Total     float64 `json:"total"`
	UpdatedAt string  `json:"updatedAt"`
}

type Summary struct {
	ItemCount   int64   `json:"itemCount"`
	UniqueItems int     `json:"uniqueItems"`
	Subtotal    float64 `json:"subtotal"`
	Total       float64 `json:"total"`
}

type Quote struct {
	Name       string
	PriceCents int64
	Image      *string
}

// PriceResolver returns an authoritative server-side quote in the application's
// currency. Prices use hundredths, matching the cart's two-decimal wire format.
type PriceResolver func(context.Context, database.DataStore, string, *string) (Quote, error)

type Service struct {
	store database.TransactionalDataStore
	price PriceResolver
	clock func() time.Time
}

func New(store database.TransactionalDataStore, price PriceResolver, clock func() time.Time) (*Service, error) {
	if store == nil || price == nil {
		return nil, errors.New("cart: transaction store and authoritative pricing are required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, price: price, clock: clock}, nil
}

func (s *Service) Get(ctx context.Context, owner string) (Cart, error) {
	return s.withCart(ctx, owner, true, nil)
}

func (s *Service) Summary(ctx context.Context, owner string) (Summary, error) {
	current, err := s.withCart(ctx, owner, false, nil)
	if errors.Is(err, ErrCartNotFound) {
		return Summary{}, nil
	}
	if err != nil {
		return Summary{}, err
	}
	out := Summary{UniqueItems: len(current.Items), Subtotal: current.Subtotal, Total: current.Total}
	for _, item := range current.Items {
		out.ItemCount += item.Quantity
	}
	return out, nil
}

func (s *Service) Add(ctx context.Context, owner string, input AddInput) (Cart, error) {
	if !resourcewire.ReferenceSegment(input.ProductID) || input.Quantity == nil {
		return Cart{}, ErrItemRequired
	}
	if !validQuantity(*input.Quantity) {
		return Cart{}, ErrInvalidQuantity
	}
	variant := input.VariantID
	if variant != nil && *variant == "" {
		variant = nil
	}
	if variant != nil && !resourcewire.ReferenceSegment(*variant) {
		return Cart{}, ErrProductMissing
	}
	return s.withCart(ctx, owner, true, func(ctx context.Context, tx database.DataStore, id string, now time.Time) error {
		quote, err := s.price(ctx, tx, input.ProductID, variant)
		if err != nil {
			return err
		}
		if strings.TrimSpace(quote.Name) == "" || quote.PriceCents < 0 || quote.PriceCents > maxUnitCents {
			return ErrInvalidPrice
		}
		where := []database.Condition{equal("cartId", id), equal("productId", input.ProductID)}
		if variant == nil {
			where = append(where, database.Condition{Field: "variantId", Operator: database.IsNull})
		} else {
			where = append(where, equal("variantId", *variant))
		}
		existing, err := tx.FindOne(ctx, "cart_items", where)
		if err != nil {
			return err
		}
		values := database.Record{"name": quote.Name, "price": decimal(quote.PriceCents), "quantity": *input.Quantity, "image": quote.Image}
		if existing != nil {
			quantity := integer(existing["quantity"]) + *input.Quantity
			if !validQuantity(quantity) {
				return ErrInvalidQuantity
			}
			values["quantity"] = quantity
			_, err = tx.UpdateByID(ctx, "cart_items", resourcewire.ID(existing["id"]), values)
			return err
		}
		values["id"], values["cartId"], values["productId"], values["variantId"], values["createdAt"] = uuid.New(), id, input.ProductID, variant, now
		if len(input.Metadata) != 0 && json.Valid(input.Metadata) {
			values["metadata"] = string(input.Metadata)
		}
		_, err = tx.Create(ctx, "cart_items", values)
		return err
	})
}

func (s *Service) UpdateQuantity(ctx context.Context, owner, item string, quantity int64) (Cart, error) {
	if !validQuantity(quantity) {
		return Cart{}, ErrInvalidQuantity
	}
	if !uuid.Valid(item) {
		return Cart{}, ErrItemNotFound
	}
	return s.withCart(ctx, owner, false, func(ctx context.Context, tx database.DataStore, id string, _ time.Time) error {
		out, err := tx.UpdateMany(ctx, "cart_items", itemScope(id, item), database.Record{"quantity": quantity})
		return itemAffected(out, err)
	})
}

func (s *Service) RemoveItem(ctx context.Context, owner, item string) (Cart, error) {
	if !uuid.Valid(item) {
		return Cart{}, ErrItemNotFound
	}
	return s.withCart(ctx, owner, false, func(ctx context.Context, tx database.DataStore, id string, _ time.Time) error {
		out, err := tx.DeleteMany(ctx, "cart_items", itemScope(id, item))
		return itemAffected(out, err)
	})
}

func (s *Service) Clear(ctx context.Context, owner string) error {
	_, err := s.withCart(ctx, owner, false, func(ctx context.Context, tx database.DataStore, id string, _ time.Time) error {
		if _, err := tx.DeleteMany(ctx, "cart_items", []database.Condition{equal("cartId", id)}); err != nil {
			return err
		}
		_, err := tx.UpdateByID(ctx, "carts", id, database.Record{"coupon": nil})
		return err
	})
	if errors.Is(err, ErrCartNotFound) {
		return nil
	}
	return err
}

func (s *Service) ApplyCoupon(ctx context.Context, owner, code string) (Cart, error) {
	if strings.TrimSpace(code) == "" {
		return Cart{}, ErrCouponRequired
	}
	if len(code) > 255 {
		return Cart{}, ErrCouponMissing
	}
	return s.withCart(ctx, owner, true, func(ctx context.Context, tx database.DataStore, id string, _ time.Time) error {
		limit := 1
		rows, err := tx.FindMany(ctx, "coupons", database.FindOptions{Select: []string{"code", "type", "value"},
			AsText: []string{"value"}, Where: []database.Condition{equal("code", code), equal("active", true)}, Limit: &limit,
		})
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return ErrCouponMissing
		}
		row := rows[0]
		value, err := cents(text(row["value"]))
		if err != nil {
			return ErrCouponMissing
		}
		kind := text(row["type"])
		if !validCoupon(kind, value) {
			return ErrCouponMissing
		}
		encoded, err := json.Marshal(Coupon{Code: text(row["code"]), Type: kind, Value: money(value)})
		if err != nil {
			return err
		}
		_, err = tx.UpdateByID(ctx, "carts", id, database.Record{"coupon": string(encoded)})
		return err
	})
}

func (s *Service) RemoveCoupon(ctx context.Context, owner string) (Cart, error) {
	return s.withCart(ctx, owner, false, func(ctx context.Context, tx database.DataStore, id string, _ time.Time) error {
		_, err := tx.UpdateByID(ctx, "carts", id, database.Record{"coupon": nil})
		return err
	})
}

type cartAction func(context.Context, database.DataStore, string, time.Time) error

func (s *Service) withCart(ctx context.Context, owner string, create bool, action cartAction) (Cart, error) {
	if !uuid.Valid(owner) {
		return Cart{}, ErrCartNotFound
	}
	var result Cart
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, tx, owner)
		if err != nil {
			return err
		}
		if !locked {
			return ErrCartNotFound
		}
		now := s.clock().UTC()
		row, err := findOrCreateCart(ctx, tx, owner, create, now)
		if err != nil {
			return err
		}
		id := resourcewire.ID(row["id"])
		if action != nil {
			if err := action(ctx, tx, id, now); err != nil {
				return err
			}
			updated, err := tx.UpdateByID(ctx, "carts", id, database.Record{"updatedAt": now})
			if err != nil {
				return err
			}
			row = updated.Data
		}
		result, err = assemble(ctx, tx, row)
		return err
	})
	return result, err
}

func findOrCreateCart(ctx context.Context, tx database.DataStore, owner string, create bool, now time.Time) (database.Record, error) {
	one := 1
	rows, err := tx.FindMany(ctx, "carts", database.FindOptions{Where: []database.Condition{equal("userId", owner)},
		Order: []database.Order{{Field: "createdAt"}, {Field: "id"}}, Limit: &one})
	if err != nil {
		return nil, err
	}
	if len(rows) != 0 {
		return rows[0], nil
	}
	if !create {
		return nil, ErrCartNotFound
	}
	created, err := tx.Create(ctx, "carts", database.Record{"id": uuid.New(), "userId": owner, "createdAt": now, "updatedAt": now})
	return created.Data, err
}

func assemble(ctx context.Context, tx database.DataStore, row database.Record) (Cart, error) {
	out := Cart{ID: resourcewire.ID(row["id"]), UserID: text(row["userId"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	if out.ID == "" || out.UserID == "" {
		return Cart{}, errors.New("cart: missing stored cart identity")
	}
	rows, err := tx.FindMany(ctx, "cart_items", database.FindOptions{Select: itemColumns, AsText: []string{"price", "metadata"},
		Where: []database.Condition{equal("cartId", out.ID)}, Order: []database.Order{{Field: "createdAt"}, {Field: "id"}},
	})
	if err != nil {
		return Cart{}, err
	}
	out.Items = make([]Item, 0, len(rows))
	var subtotal int64
	for _, row := range rows {
		price, err := cents(text(row["price"]))
		quantity := integer(row["quantity"])
		if err != nil || !validQuantity(quantity) || price > maxUnitCents || price > (maxTotalCents-subtotal)/quantity {
			return Cart{}, ErrInvalidPrice
		}
		item := Item{ID: resourcewire.ID(row["id"]), ProductID: text(row["productId"]), VariantID: resourcewire.OptionalString(row["variantId"]),
			Name: text(row["name"]), Price: money(price), Quantity: quantity, Image: resourcewire.OptionalString(row["image"])}
		meta := strings.TrimSpace(text(row["metadata"]))
		if meta != "" && meta != "null" && json.Valid([]byte(meta)) {
			item.Metadata = json.RawMessage(meta)
		}
		subtotal += price * quantity
		out.Items = append(out.Items, item)
	}
	out.Subtotal = money(subtotal)
	coupon, err := resourcewire.DecodeJSON[*Coupon](row["coupon"])
	var discount int64
	if err == nil && coupon != nil && coupon.Code != "" {
		value, err := cents(strconv.FormatFloat(coupon.Value, 'f', -1, 64))
		if err == nil && validCoupon(coupon.Type, value) {
			out.Coupon = coupon
			discount = value
			if coupon.Type == "percentage" {
				discount = subtotal/10_000*value + (subtotal%10_000*value+5000)/10_000
			}
			discount = min(discount, subtotal)
		}
	}
	out.Discount, out.Total = money(discount), money(subtotal-discount)
	return out, nil
}

func cents(raw string) (int64, error) {
	value, ok := new(big.Rat).SetString(raw)
	if !ok || value.Sign() < 0 {
		return 0, ErrInvalidPrice
	}
	value.Mul(value, big.NewRat(100, 1))
	if !value.IsInt() || !value.Num().IsInt64() {
		return 0, ErrInvalidPrice
	}
	return value.Num().Int64(), nil
}

func decimal(cents int64) string {
	part := cents % 100
	fraction := strconv.FormatInt(part, 10)
	if part < 10 {
		fraction = "0" + fraction
	}
	return strconv.FormatInt(cents/100, 10) + "." + fraction
}

func money(cents int64) float64 { return float64(cents) / 100 }

func validCoupon(kind string, value int64) bool {
	return value >= 0 && (kind == "fixed" && value <= maxTotalCents || kind == "percentage" && value <= 10_000)
}

func validQuantity(quantity int64) bool { return 1 <= quantity && quantity <= 2147483647 }

func text(value any) string { result, _ := value.(string); return result }

func integer(value any) int64 {
	switch n := value.(type) {
	case int64:
		return n
	case int32:
		return int64(n)
	default:
		return 0
	}
}

func itemScope(cart, item string) []database.Condition {
	return []database.Condition{equal("cartId", cart), equal("id", item)}
}

func itemAffected(result database.Mutation, err error) error {
	if err != nil {
		return err
	}
	if result.Affected != 1 {
		return ErrItemNotFound
	}
	return nil
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
