package inventory_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/resources/inventory"
)

func TestInventoryStoredRowsToPublicContract(t *testing.T) {
	row := database.Record{"productId": "go-widget", "variantId": "go-blue", "total": int32(12), "reserved": int64(2), "lowStockThreshold": 10}
	stock := inventory.StockFromRow(row)
	alert := inventory.AlertFromRow(row)
	if stock.Available != 10 || stock.Total != 12 || stock.Reserved != 2 || !stock.IsLowStock || stock.VariantID == nil || *stock.VariantID != "go-blue" ||
		alert.Available != stock.Available || alert.Threshold != stock.LowStockThreshold || alert.VariantID == nil || *alert.VariantID != *stock.VariantID {
		t.Fatal("stock and low-stock alert mappings lost a quantity, variant, or inclusive threshold")
	}
	when := time.Date(2026, 12, 9, 23, 25, 11, 567_000_000, time.FixedZone("go-fixture", 2*3600))
	legacy := inventory.ReservationFromRow(database.Record{"id": "go-reservation", "productId": "go-widget", "variantId": "",
		"quantity": int32(3), "orderId": "go-order", "userId": nil, "createdAt": when})
	movement := inventory.MovementFromRow(database.Record{"id": "go-movement", "productId": "go-widget", "variantId": nil,
		"type": "reservation", "quantity": int64(-3), "reason": "", "referenceId": legacy.ID, "createdAt": when})
	if legacy.ProductID != "go-widget" || legacy.OrderID != "go-order" || legacy.Quantity != 3 || legacy.CreatedAt != "2026-12-09T21:25:11.567Z" ||
		movement.CreatedAt != legacy.CreatedAt || movement.Quantity != -3 || movement.Type != "reservation" || movement.ReferenceID == nil || *movement.ReferenceID != legacy.ID {
		t.Fatal("reservation or movement mapping changed a public field")
	}
	data, err := json.Marshal([]any{legacy, movement})
	if err != nil || strings.Contains(string(data), `"variantId"`) || strings.Contains(string(data), `"userId"`) || strings.Contains(string(data), `"reason"`) {
		t.Fatal("empty optional inventory values appeared in the JSON response")
	}
}
