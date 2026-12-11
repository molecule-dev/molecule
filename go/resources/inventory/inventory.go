// Package inventory maintains stock counts, owner-bound reservations, and movement history.
package inventory

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const stockTable = "inventory_stock"
const reservationTable = "inventory_reservations"
const movementTable = "inventory_movements"
const maxStock = 2147483647

const (
	PermissionAction   = "manage"
	PermissionResource = "inventory"
	AdminPermission    = PermissionResource + ":" + PermissionAction
)

var (
	ErrForbidden          = errors.New("inventory: administrator permission required")
	ErrReservationOwner   = errors.New("inventory: reservation belongs to another user")
	ErrStockMissing       = errors.New("inventory: stock record not found")
	ErrReservationMissing = errors.New("inventory: reservation not found")
	ErrAdjustment         = errors.New("inventory: invalid adjustment")
	ErrNegative           = errors.New("inventory: negative quantity")
	ErrInvalidQuantity    = errors.New("inventory: quantity must be at least one")
	ErrOrderRequired      = errors.New("inventory: order ID is required")
	ErrInsufficient       = errors.New("inventory: insufficient available stock")
	ErrReserved           = errors.New("inventory: adjustment would remove reserved stock")
	ErrSetReserved        = errors.New("inventory: total cannot fall below reserved stock")
)

type Stock struct {
	ProductID         string  `json:"productId"`
	VariantID         *string `json:"variantId,omitempty"`
	Available         int64   `json:"available"`
	Reserved          int64   `json:"reserved"`
	Total             int64   `json:"total"`
	LowStockThreshold int64   `json:"lowStockThreshold"`
	IsLowStock        bool    `json:"isLowStock"`
}

type Reservation struct {
	ID        string  `json:"id"`
	ProductID string  `json:"productId"`
	VariantID *string `json:"variantId,omitempty"`
	Quantity  int64   `json:"quantity"`
	OrderID   string  `json:"orderId"`
	UserID    *string `json:"userId,omitempty"`
	CreatedAt string  `json:"createdAt"`
}

type Movement struct {
	ID          string  `json:"id"`
	ProductID   string  `json:"productId"`
	VariantID   *string `json:"variantId,omitempty"`
	Type        string  `json:"type"`
	Quantity    int64   `json:"quantity"`
	Reason      *string `json:"reason,omitempty"`
	ReferenceID *string `json:"referenceId,omitempty"`
	CreatedAt   string  `json:"createdAt"`
}

type Alert struct {
	ProductID string  `json:"productId"`
	VariantID *string `json:"variantId,omitempty"`
	Available int64   `json:"available"`
	Threshold int64   `json:"threshold"`
}

type MovementPage struct {
	Data  []Movement `json:"data"`
	Total int64      `json:"total"`
	Page  int        `json:"page"`
	Limit int        `json:"limit"`
}

type Adjustment struct {
	ProductID string  `json:"productId"`
	VariantID *string `json:"variantId"`
	Quantity  *int64  `json:"quantity"`
	Type      string  `json:"type"`
	Reason    *string `json:"reason"`
}

type BulkItem struct {
	ProductID string  `json:"productId"`
	VariantID *string `json:"variantId,omitempty"`
	Success   bool    `json:"success"`
	Error     string  `json:"error,omitempty"`
	Stock     *Stock  `json:"stock,omitempty"`
}

type BulkResult struct {
	Total     int        `json:"total"`
	Succeeded int        `json:"succeeded"`
	Failed    int        `json:"failed"`
	Results   []BulkItem `json:"results"`
}

type Service struct {
	store  database.TransactionalDataStore
	access permissions.Provider
	clock  func() time.Time
}

func New(store database.TransactionalDataStore, access permissions.Provider, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, access: access, clock: clock}
}

// Editor is scoped to an approved inventory administrator.
type Editor struct{ service *Service }

func (s *Service) Editor(ctx context.Context, actor string) (*Editor, error) {
	return s.SessionEditor(ctx, jwt.Claims{UserID: actor})
}

// SessionEditor checks verified application claims and the configured permissions bond.
func (s *Service) SessionEditor(ctx context.Context, session jwt.Claims) (*Editor, error) {
	if !s.isAdmin(ctx, session) {
		return nil, ErrForbidden
	}
	return &Editor{service: s}, nil
}

func (s *Service) isAdmin(ctx context.Context, session jwt.Claims) bool {
	return session.UserID != "" && (session.Authorization.AllowsAdministration(AdminPermission) ||
		permissions.UserAllowed(ctx, s.access, session.UserID, PermissionAction, PermissionResource))
}

func (s *Service) Stock(ctx context.Context, product string, variant *string) (Stock, error) {
	if !validReference(product, variant) {
		return Stock{}, ErrStockMissing
	}
	row, err := s.store.FindOne(ctx, stockTable, reference(product, variant))
	if err != nil {
		return Stock{}, err
	}
	if row == nil {
		return Stock{}, ErrStockMissing
	}
	return StockFromRow(row), nil
}

func (s *Service) Alerts(ctx context.Context, override *int64) ([]Alert, error) {
	rows, err := s.store.FindMany(ctx, stockTable, database.FindOptions{Order: []database.Order{{Field: "productId"}, {Field: "variantId"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Alert, 0)
	for _, row := range rows {
		alert := AlertFromRow(row)
		threshold := alert.Threshold
		if override != nil {
			threshold = *override
		}
		if alert.Available <= threshold {
			result = append(result, alert)
		}
	}
	return result, nil
}

func (s *Service) Movements(ctx context.Context, product string, page, limit int) (MovementPage, error) {
	if limit == 0 {
		limit = 20
	}
	page, limit = min(21474836, max(1, page)), min(100, max(1, limit))
	where := []database.Condition{equal("productId", product)}
	rows, err := s.store.FindMany(ctx, movementTable, database.FindOptions{Where: where,
		Order: []database.Order{{Field: "createdAt", Descending: true}, {Field: "id"}}, Limit: &limit, Offset: (page - 1) * limit,
	})
	if err != nil {
		return MovementPage{}, err
	}
	total, err := s.store.Count(ctx, movementTable, where)
	if err != nil {
		return MovementPage{}, err
	}
	result := MovementPage{Data: make([]Movement, 0, len(rows)), Total: total, Page: page, Limit: limit}
	for _, row := range rows {
		result.Data = append(result.Data, MovementFromRow(row))
	}
	return result, nil
}

func (e *Editor) Adjust(ctx context.Context, input Adjustment) (Stock, error) {
	if e == nil || e.service == nil {
		return Stock{}, ErrForbidden
	}
	if !validReference(input.ProductID, input.VariantID) || input.Quantity == nil ||
		(input.Type != "add" && input.Type != "remove" && input.Type != "set") {
		return Stock{}, ErrAdjustment
	}
	if *input.Quantity < 0 {
		return Stock{}, ErrNegative
	}
	if *input.Quantity > maxStock {
		return Stock{}, ErrAdjustment
	}
	input.VariantID = normalizeVariant(input.VariantID)
	var out Stock
	// Two first-time writers may race to create the same stock record.
	// Retry only a confirmed unique conflict after its transaction rolls back.
	for range 8 {
		err := e.service.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
			row, err := lockStock(ctx, tx, input.ProductID, input.VariantID)
			if err != nil && !errors.Is(err, ErrStockMissing) {
				return err
			}
			info := StockFromRow(row)
			quantity, change := *input.Quantity, *input.Quantity
			switch input.Type {
			case "add":
				info.Total += quantity
			case "remove":
				change = -quantity
				if row != nil {
					info.Total -= quantity
				}
			case "set":
				info.Total = quantity
			}
			if info.Total < info.Reserved {
				if input.Type == "set" {
					return ErrSetReserved
				}
				return ErrReserved
			}
			if info.Total > maxStock {
				return ErrAdjustment
			}
			now := e.service.clock().UTC()
			if row == nil {
				created, err := tx.Create(ctx, stockTable, database.Record{"id": uuid.New(), "productId": input.ProductID,
					"variantId": input.VariantID, "total": info.Total, "reserved": 0, "lowStockThreshold": 10,
					"createdAt": now, "updatedAt": now})
				if err != nil {
					return err
				}
				if created.Data == nil {
					return errors.New("inventory: database omitted the created stock row")
				}
				out = StockFromRow(created.Data)
			} else {
				updated, err := tx.UpdateByID(ctx, stockTable, resourcewire.ID(row["id"]), database.Record{"total": info.Total, "updatedAt": now})
				if err != nil {
					return err
				}
				out = StockFromRow(updated.Data)
			}
			return movement(ctx, tx, input.ProductID, input.VariantID, "adjustment", change, input.Reason, nil, now)
		})
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return out, err
		}
	}
	return Stock{}, errors.New("inventory: failed to allocate stock row")
}

func (e *Editor) Bulk(ctx context.Context, adjustments []Adjustment) BulkResult {
	result := BulkResult{Total: len(adjustments), Results: make([]BulkItem, 0, len(adjustments))}
	for _, adjustment := range adjustments {
		item := BulkItem{ProductID: adjustment.ProductID, VariantID: adjustment.VariantID}
		if item.ProductID == "" {
			item.ProductID = "unknown"
		}
		updated, err := e.Adjust(ctx, adjustment)
		if err == nil {
			item.Success, item.Stock = true, &updated
			result.Succeeded++
		} else {
			item.Error = adjustmentError(err)
			result.Failed++
		}
		result.Results = append(result.Results, item)
	}
	return result
}

func (s *Service) Reserve(ctx context.Context, actor, product string, variant *string, order string, quantity int64) (Reservation, error) {
	if actor == "" {
		return Reservation{}, ErrForbidden
	}
	if !validReference(product, variant) {
		return Reservation{}, ErrStockMissing
	}
	if quantity < 1 || quantity > maxStock {
		return Reservation{}, ErrInvalidQuantity
	}
	if !resourcewire.ReferenceSegment(order) || strings.TrimSpace(order) == "" {
		return Reservation{}, ErrOrderRequired
	}
	variant = normalizeVariant(variant)
	var result Reservation
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		current, err := lockStock(ctx, tx, product, variant)
		if err != nil {
			return err
		}
		info := StockFromRow(current)
		if info.Available < quantity {
			return ErrInsufficient
		}
		now := s.clock().UTC()
		created, err := tx.Create(ctx, reservationTable, database.Record{"id": uuid.New(), "productId": product,
			"variantId": variant, "orderId": order, "quantity": quantity, "userId": actor, "createdAt": now})
		if err != nil {
			return err
		}
		if created.Data == nil {
			return errors.New("inventory: database omitted the created reservation")
		}
		if _, err := tx.UpdateByID(ctx, stockTable, resourcewire.ID(current["id"]), database.Record{
			"reserved": info.Reserved + quantity, "updatedAt": now,
		}); err != nil {
			return err
		}
		result = ReservationFromRow(created.Data)
		return movement(ctx, tx, product, variant, "reservation", -quantity, nil, &order, now)
	})
	return result, err
}

func (s *Service) Resolve(ctx context.Context, actor, id string, confirm bool) error {
	return s.ResolveSession(ctx, jwt.Claims{UserID: actor}, id, confirm)
}

// ResolveSession releases or confirms a reservation using a verified owner or administrator session.
func (s *Service) ResolveSession(ctx context.Context, session jwt.Claims, id string, confirm bool) error {
	actor := session.UserID
	if actor == "" {
		return ErrForbidden
	}
	if !uuid.Valid(id) {
		return ErrReservationMissing
	}
	isEditor := s.isAdmin(ctx, session)
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		row, err := tx.FindByID(ctx, reservationTable, id)
		if err != nil {
			return err
		}
		if row == nil {
			return ErrReservationMissing
		}
		item := ReservationFromRow(row)
		if !isEditor && (item.UserID == nil || *item.UserID != actor) {
			return ErrReservationOwner
		}
		// Deleting the owned reservation claims the transition. A failed
		// stock or audit write rolls the claim back in the same transaction.
		where := []database.Condition{equal("id", id)}
		if !isEditor {
			where = append(where, equal("userId", actor))
		}
		removed, err := tx.DeleteMany(ctx, reservationTable, where)
		if err != nil {
			return err
		}
		if removed.Affected != 1 {
			return ErrReservationMissing
		}
		current, err := lockStock(ctx, tx, item.ProductID, item.VariantID)
		if err != nil && !errors.Is(err, ErrStockMissing) {
			return err
		}
		now := s.clock().UTC()
		name, change := "release", item.Quantity
		if confirm {
			name, change = "confirmation", -item.Quantity
		}
		if current != nil {
			info := StockFromRow(current)
			data := database.Record{"reserved": max(0, info.Reserved-item.Quantity), "updatedAt": now}
			if confirm {
				if info.Total < item.Quantity {
					return ErrInsufficient
				}
				data["total"] = info.Total - item.Quantity
			}
			if _, err := tx.UpdateByID(ctx, stockTable, resourcewire.ID(current["id"]), data); err != nil {
				return err
			}
		}
		return movement(ctx, tx, item.ProductID, item.VariantID, name, change, nil, &id, now)
	})
}

func lockStock(ctx context.Context, tx database.DataStore, product string, variant *string) (database.Record, error) {
	where := reference(product, variant)
	row, err := tx.FindOne(ctx, stockTable, where)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, ErrStockMissing
	}
	id := resourcewire.ID(row["id"])
	result, err := tx.UpdateMany(ctx, stockTable, append(where, equal("id", id)), database.Record{"id": id})
	if err != nil {
		return nil, err
	}
	if result.Affected != 1 {
		return nil, ErrStockMissing
	}
	return tx.FindByID(ctx, stockTable, id)
}

func movement(ctx context.Context, tx database.DataStore, product string, variant *string, kind string, quantity int64, reason, ref *string, now time.Time) error {
	_, err := tx.Create(ctx, movementTable, database.Record{"id": uuid.New(), "productId": product, "variantId": variant, "type": kind,
		"quantity": quantity, "reason": reason, "referenceId": ref, "createdAt": now,
	})
	return err
}

func reference(product string, variant *string) []database.Condition {
	where := []database.Condition{equal("productId", product)}
	if variant == nil || *variant == "" {
		return append(where, database.Condition{Field: "variantId", Operator: database.IsNull})
	}
	return append(where, equal("variantId", *variant))
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func validReference(product string, variant *string) bool {
	return resourcewire.ReferenceSegment(product) && (variant == nil || *variant == "" || resourcewire.ReferenceSegment(*variant))
}

// StockFromRow projects a stored inventory record into public stock information.
func StockFromRow(row database.Record) Stock {
	result := Stock{ProductID: text(row["productId"]), VariantID: optional(row["variantId"]),
		Reserved: number(row["reserved"]), Total: number(row["total"]), LowStockThreshold: number(row["lowStockThreshold"])}
	result.Available = result.Total - result.Reserved
	result.IsLowStock = result.Available <= result.LowStockThreshold
	return result
}

// ReservationFromRow projects a stored reservation and handles legacy null owner IDs.
func ReservationFromRow(row database.Record) Reservation {
	return Reservation{ID: resourcewire.ID(row["id"]), ProductID: text(row["productId"]), VariantID: optional(row["variantId"]),
		Quantity: number(row["quantity"]), OrderID: text(row["orderId"]), UserID: optional(row["userId"]), CreatedAt: resourcewire.Time(row["createdAt"])}
}

// MovementFromRow projects one stored change in stock.
func MovementFromRow(row database.Record) Movement {
	return Movement{ID: resourcewire.ID(row["id"]), ProductID: text(row["productId"]),
		VariantID: optional(row["variantId"]), Type: text(row["type"]), Quantity: number(row["quantity"]),
		Reason: optional(row["reason"]), ReferenceID: optional(row["referenceId"]), CreatedAt: resourcewire.Time(row["createdAt"])}
}

// AlertFromRow calculates the available units and configured low-stock threshold.
func AlertFromRow(row database.Record) Alert {
	return Alert{ProductID: text(row["productId"]), VariantID: optional(row["variantId"]),
		Available: number(row["total"]) - number(row["reserved"]), Threshold: number(row["lowStockThreshold"])}
}

func text(value any) string { result, _ := value.(string); return result }

func optional(value any) *string {
	if value := text(value); value != "" {
		return &value
	}
	return nil
}

func normalizeVariant(value *string) *string {
	if value == nil || *value == "" {
		return nil
	}
	return value
}

func number(value any) int64 {
	switch n := value.(type) {
	case int:
		return int64(n)
	case int64:
		return n
	case int32:
		return int64(n)
	default:
		return 0
	}
}

func adjustmentError(err error) string {
	switch {
	case errors.Is(err, ErrAdjustment), errors.Is(err, ErrNegative):
		return "Invalid adjustment parameters"
	case errors.Is(err, ErrReserved):
		return "Would drop below reserved quantity"
	case errors.Is(err, ErrSetReserved):
		return "Value is below reserved quantity"
	default:
		return "Internal error processing adjustment"
	}
}
