// Package product manages the public product and variant catalog.
package product

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/slug"
)

const products = "products"
const variants = "product_variants"

const (
	PermissionAction   = "manage"
	PermissionResource = "product"
	AdminPermission    = PermissionResource + ":" + PermissionAction
)

type Status string

const (
	Draft    Status = "draft"
	Active   Status = "active"
	Archived Status = "archived"
)

var (
	ErrForbidden           = errors.New("product: permission required")
	ErrNotFound            = errors.New("product: product not found")
	ErrNameRequired        = errors.New("product: name is required")
	ErrVariantNameRequired = errors.New("product: variant name is required")
	ErrInvalidName         = errors.New("product: invalid name")
	ErrInvalidPrice        = errors.New("product: invalid price")
	ErrInvalidFields       = errors.New("product: invalid fields")
)

var currency = regexp.MustCompile(`^[A-Z]{3}$`)

type Product struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Slug        string  `json:"slug"`
	Description *string `json:"description"`
	Price       int64   `json:"price"`
	Currency    string  `json:"currency"`
	Status      Status  `json:"status"`
	ImageURL    *string `json:"imageUrl"`
	SKU         *string `json:"sku"`
	Inventory   *int64  `json:"inventory"`
	CreatedAt   string  `json:"createdAt"`
	UpdatedAt   string  `json:"updatedAt"`
	DeletedAt   *string `json:"deletedAt"`
}

type Variant struct {
	ID        string  `json:"id"`
	ProductID string  `json:"productId"`
	Name      string  `json:"name"`
	SKU       *string `json:"sku"`
	Price     *int64  `json:"price"`
	Inventory *int64  `json:"inventory"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
}

type Input struct {
	Name        resourcewire.Optional[*string] `json:"name"`
	Description resourcewire.Optional[*string] `json:"description"`
	Price       resourcewire.Optional[*int64]  `json:"price"`
	Currency    resourcewire.Optional[*string] `json:"currency"`
	Status      resourcewire.Optional[*Status] `json:"status"`
	ImageURL    resourcewire.Optional[*string] `json:"imageUrl"`
	SKU         resourcewire.Optional[*string] `json:"sku"`
	Inventory   resourcewire.Optional[*int64]  `json:"inventory"`
}

type VariantInput struct {
	Name      string  `json:"name"`
	SKU       *string `json:"sku"`
	Price     *int64  `json:"price"`
	Inventory *int64  `json:"inventory"`
}

type Page struct {
	Data    []Product `json:"data"`
	Page    int       `json:"page"`
	PerPage int       `json:"perPage"`
}

type Catalog struct {
	store  database.TransactionalDataStore
	access permissions.Provider
	clock  func() time.Time
}

func New(store database.TransactionalDataStore, access permissions.Provider, clock func() time.Time) *Catalog {
	if clock == nil {
		clock = time.Now
	}
	return &Catalog{store: store, access: access, clock: clock}
}

// Editor is scoped to an approved product catalog administrator.
type Editor struct{ catalog *Catalog }

func (c *Catalog) Editor(ctx context.Context, userID string) (*Editor, error) {
	return c.SessionEditor(ctx, jwt.Claims{UserID: userID})
}

// SessionEditor accepts verified session claims or the catalog's permission provider.
func (c *Catalog) SessionEditor(ctx context.Context, session jwt.Claims) (*Editor, error) {
	if session.UserID == "" || !session.Authorization.AllowsAdministration(AdminPermission) &&
		!permissions.UserAllowed(ctx, c.access, session.UserID, PermissionAction, PermissionResource) {
		return nil, ErrForbidden
	}
	return &Editor{catalog: c}, nil
}

func (c *Catalog) List(ctx context.Context, page, perPage int, status string) (Page, error) {
	where := []database.Condition{{Field: "deletedAt", Operator: database.IsNull}}
	if status != "" {
		where = append(where, equal("status", status))
	}
	if perPage == 0 {
		perPage = 20
	}
	page, perPage = min(21474836, max(1, page)), min(100, max(1, perPage))
	rows, err := c.store.FindMany(ctx, products, database.FindOptions{Where: where, Order: []database.Order{
		{Field: "createdAt", Descending: true}, {Field: "id"},
	}, Limit: &perPage, Offset: (page - 1) * perPage})
	if err != nil {
		return Page{}, err
	}
	data := make([]Product, 0, len(rows))
	for _, row := range rows {
		data = append(data, decodeProduct(row))
	}
	return Page{Data: data, Page: page, PerPage: perPage}, nil
}

func (c *Catalog) Get(ctx context.Context, id string) (Product, error) { return get(ctx, c.store, id) }

// PurchaseItem resolves a purchasable product and an optional variant through
// the caller's transaction. Prices from a request body never enter this path.
func PurchaseItem(ctx context.Context, store database.DataStore, productID string, variantID *string) (Product, *Variant, error) {
	item, err := get(ctx, store, productID)
	if err != nil {
		return Product{}, nil, err
	}
	if item.Status != Active {
		return Product{}, nil, ErrNotFound
	}
	if variantID == nil {
		return item, nil, nil
	}
	if !uuid.Valid(*variantID) {
		return Product{}, nil, ErrNotFound
	}
	row, err := store.FindOne(ctx, variants, []database.Condition{equal("id", *variantID), equal("productId", productID)})
	if err != nil {
		return Product{}, nil, err
	}
	if row == nil {
		return Product{}, nil, ErrNotFound
	}
	variant := decodeVariant(row)
	return item, &variant, nil
}

func (c *Catalog) Variants(ctx context.Context, id string) ([]Variant, error) {
	if _, err := c.Get(ctx, id); err != nil {
		return nil, err
	}
	rows, err := c.store.FindMany(ctx, variants, database.FindOptions{Where: []database.Condition{equal("productId", id)},
		Order: []database.Order{{Field: "createdAt"}, {Field: "id"}},
	})
	if err != nil {
		return nil, err
	}
	data := make([]Variant, 0, len(rows))
	for _, row := range rows {
		data = append(data, decodeVariant(row))
	}
	return data, nil
}

func (e *Editor) Create(ctx context.Context, input Input) (Product, error) {
	if e == nil || e.catalog == nil {
		return Product{}, ErrForbidden
	}
	values, err := input.values(true)
	if err != nil {
		return Product{}, err
	}
	if slug.Slugify(*input.Name.Value, slug.Options{MaxLength: 255}) == "" {
		return Product{}, ErrInvalidName
	}
	values["name"] = strings.TrimSpace(*input.Name.Value)
	store := e.catalog.store
	now := e.catalog.clock().UTC()
	values["id"], values["createdAt"], values["updatedAt"] = uuid.New(), now, now
	for range 24 {
		name, err := slug.UniqueInTable(ctx, store, products, "slug", *input.Name.Value, "", slug.UniqueOptions{
			Options: slug.Options{MaxLength: 255},
		})
		if err != nil {
			return Product{}, err
		}
		values["slug"] = name
		created, err := store.Create(ctx, products, values)
		if err == nil && created.Data != nil {
			return decodeProduct(created.Data), nil
		}
		if err == nil {
			return Product{}, errors.New("product: database omitted the created row")
		}
		var collision *database.UniqueViolation
		if !errors.As(err, &collision) {
			return Product{}, err
		}
	}
	return Product{}, errors.New("product: concurrent slug allocation failed")
}

func (e *Editor) Update(ctx context.Context, id string, input Input) (Product, error) {
	if e == nil || e.catalog == nil {
		return Product{}, ErrForbidden
	}
	if !uuid.Valid(id) {
		return Product{}, ErrNotFound
	}
	data, err := input.values(false)
	if err != nil {
		return Product{}, err
	}
	data["updatedAt"] = e.catalog.clock().UTC()
	var out Product
	err = e.catalog.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		result, err := tx.UpdateMany(ctx, products, live(id), data)
		if err != nil {
			return err
		}
		if result.Affected != 1 {
			return ErrNotFound
		}
		out, err = get(ctx, tx, id)
		return err
	})
	return out, err
}

func (e *Editor) Delete(ctx context.Context, id string) error {
	if e == nil || e.catalog == nil {
		return ErrForbidden
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	now := e.catalog.clock().UTC()
	result, err := e.catalog.store.UpdateMany(ctx, products, live(id), database.Record{"deletedAt": now, "updatedAt": now})
	if err != nil {
		return err
	}
	if result.Affected != 1 {
		return ErrNotFound
	}
	return nil
}

func (e *Editor) CreateVariant(ctx context.Context, productID string, input VariantInput) (Variant, error) {
	if e == nil || e.catalog == nil {
		return Variant{}, ErrForbidden
	}
	if !uuid.Valid(productID) {
		return Variant{}, ErrNotFound
	}
	name := strings.TrimSpace(input.Name)
	if name == "" {
		return Variant{}, ErrVariantNameRequired
	}
	if size(name) > 255 || input.SKU != nil && size(*input.SKU) > 100 || !validInventory(input.Inventory) {
		return Variant{}, ErrInvalidFields
	}
	if input.Price != nil && !validPrice(*input.Price) {
		return Variant{}, ErrInvalidPrice
	}
	var out Variant
	err := e.catalog.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := tx.UpdateMany(ctx, products, live(productID), database.Record{"id": productID})
		if err != nil {
			return err
		}
		if locked.Affected != 1 {
			return ErrNotFound
		}
		now := e.catalog.clock().UTC()
		result, err := tx.Create(ctx, variants, database.Record{"id": uuid.New(), "productId": productID, "name": name,
			"sku": input.SKU, "price": input.Price, "inventory": input.Inventory, "createdAt": now, "updatedAt": now})
		if err != nil {
			return err
		}
		if result.Data == nil {
			return errors.New("product: database omitted the created variant")
		}
		out = decodeVariant(result.Data)
		return nil
	})
	return out, err
}

func (input Input) values(create bool) (database.Record, error) {
	out := make(database.Record)
	if create || input.Name.Set {
		if input.Name.Value == nil || strings.TrimSpace(*input.Name.Value) == "" {
			return nil, ErrNameRequired
		}
		if size(*input.Name.Value) > 255 {
			return nil, ErrInvalidName
		}
		out["name"] = *input.Name.Value
	}
	if create || input.Price.Set {
		if input.Price.Value == nil || !validPrice(*input.Price.Value) {
			return nil, ErrInvalidPrice
		}
		out["price"] = *input.Price.Value
	}
	if input.Currency.Set {
		if input.Currency.Value == nil || !currency.MatchString(*input.Currency.Value) {
			return nil, ErrInvalidFields
		}
		out["currency"] = *input.Currency.Value
	}
	if input.Status.Set {
		if input.Status.Value == nil {
			return nil, ErrInvalidFields
		}
		switch *input.Status.Value {
		case Draft, Active, Archived:
			out["status"] = string(*input.Status.Value)
		default:
			return nil, ErrInvalidFields
		}
	}
	for _, field := range []struct {
		name  string
		value resourcewire.Optional[*string]
		limit int
	}{{"description", input.Description, 1 << 20}, {"imageUrl", input.ImageURL, 2048}, {"sku", input.SKU, 100}} {
		if field.value.Set {
			if field.value.Value != nil && size(*field.value.Value) > field.limit {
				return nil, ErrInvalidFields
			}
			out[field.name] = field.value.Value
		}
	}
	if input.Inventory.Set {
		if !validInventory(input.Inventory.Value) {
			return nil, ErrInvalidFields
		}
		out["inventory"] = input.Inventory.Value
	}
	return out, nil
}

func get(ctx context.Context, store database.DataStore, id string) (Product, error) {
	if !uuid.Valid(id) {
		return Product{}, ErrNotFound
	}
	row, err := store.FindOne(ctx, products, live(id))
	if err != nil {
		return Product{}, err
	}
	if row == nil {
		return Product{}, ErrNotFound
	}
	return decodeProduct(row), nil
}

func live(id string) []database.Condition {
	return []database.Condition{equal("id", id), {Field: "deletedAt", Operator: database.IsNull}}
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func validPrice(amount int64) bool { return amount >= 0 && amount <= 9007199254740991 }

func validInventory(count *int64) bool {
	return count == nil || *count >= 0 && *count <= 2147483647
}

func size(value string) int { return len(utf16.Encode([]rune(value))) }

func decodeProduct(row database.Record) Product {
	result := Product{ID: resourcewire.ID(row["id"]), Description: resourcewire.OptionalString(row["description"]),
		ImageURL: resourcewire.OptionalString(row["imageUrl"]), SKU: resourcewire.OptionalString(row["sku"]),
		Inventory: integer(row["inventory"]), CreatedAt: resourcewire.Time(row["createdAt"]),
		UpdatedAt: resourcewire.Time(row["updatedAt"]), DeletedAt: resourcewire.OptionalTime(row["deletedAt"])}
	result.Name, _ = row["name"].(string)
	result.Slug, _ = row["slug"].(string)
	result.Currency, _ = row["currency"].(string)
	status, _ := row["status"].(string)
	result.Status = Status(status)
	if price := integer(row["price"]); price != nil {
		result.Price = *price
	}
	return result
}

func decodeVariant(row database.Record) Variant {
	result := Variant{ID: resourcewire.ID(row["id"]), ProductID: resourcewire.ID(row["productId"]),
		SKU: resourcewire.OptionalString(row["sku"]), Price: integer(row["price"]), Inventory: integer(row["inventory"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	result.Name, _ = row["name"].(string)
	return result
}

func integer(value any) *int64 {
	switch number := value.(type) {
	case int64:
		return &number
	case int32:
		widened := int64(number)
		return &widened
	default:
		return nil
	}
}
