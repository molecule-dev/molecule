package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/order"
	"github.com/molecule-dev/molecule/go/resources/product"
)

func TestSQLiteOrdersHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-orders.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite order fixture")
	}
	orderHTTP(t, pool, false)
}

func TestPostgreSQLOrdersHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL order fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	orderHTTP(t, pool, true)
}

func orderHTTP(t *testing.T, pool database.Pool, jsonb bool) {
	const api = "/api/orders"
	const products = "/api/products"
	// Verify the app can start over a schema that predates line positions.
	for _, schema := range orderSchema {
		if jsonb {
			schema = strings.NewReplacer(`"shippingAddress" TEXT`, `"shippingAddress" JSONB`,
				`"billingAddress" TEXT`, `"billingAddress" JSONB`, `"metadata" TEXT`, `"metadata" JSONB`).Replace(schema)
		}
		if _, err := pool.Exec(t.Context(), schema); err != nil {
			t.Fatal("legacy order schema could not be initialized")
		}
	}
	if _, err := pool.Exec(t.Context(), `ALTER TABLE "order_items" DROP COLUMN "position"`); err != nil {
		t.Fatal("legacy order items could not be initialized")
	}
	legacyOrder, legacyBuyer, legacyItem := uuid.New(), uuid.New(), uuid.New()
	if _, err := pool.Exec(t.Context(), `INSERT INTO "orders" ("id", "userId", "total", "createdAt", "updatedAt")
		VALUES ($1, $2, -3.50, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, legacyOrder, legacyBuyer); err != nil {
		t.Fatal("legacy order could not be written")
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO "order_items" ("id", "orderId", "productId", "name", "price", "quantity")
		VALUES ($1, $2, 'go-legacy', 'Go past product', 1.00, 1)`, legacyItem, legacyOrder); err != nil {
		t.Fatal("legacy item could not be written")
	}

	access := custom.New(custom.Config{})
	var merchantID string
	var merchantEnabled atomic.Bool
	merchant := func(_ context.Context, actor, id, buyer string) bool {
		return merchantEnabled.Load() && actor == merchantID && actor != buyer && isID(id)
	}
	terms := func(_ context.Context, _ database.DataStore, input order.TermsInput) (order.Terms, error) {
		if input.ShippingAddress != nil && input.ShippingAddress.Country == "EE" {
			return order.Terms{Tax: 6250, Shipping: 30000, Discount: 10000}, nil
		}
		return order.Terms{}, nil
	}
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, OrderTerms: terms, OrderMerchant: merchant,
		Resources: []Resource{ResourceUser, ResourceProduct, ResourceOrder}})
	buyer, buyerID := f.signup("go-order-buyer")
	outsider, _ := f.signup("go-order-outsider")
	merchantToken, merchantAccount := f.signup("go-order-merchant")
	merchantID = merchantAccount
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-order-catalog-managers",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "product"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+merchantID, role.Name, "") != nil {
		t.Fatal("catalog management grant could not be installed")
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	pricing, err := catalogOrderPricing("")
	if err != nil {
		t.Fatal("built-in catalog pricing could not initialize")
	}
	svc, err := order.New(store, pricing, terms, merchant, nil)
	if err != nil {
		t.Fatal("order service could not initialize")
	}
	if got, err := svc.Read(t.Context(), legacyBuyer, legacyOrder); err != nil || got.Total != -3.5 || len(got.Items) != 1 || got.Items[0].ID != legacyItem {
		t.Fatal("schema migration did not preserve the legacy order with its existing totals and items")
	}

	createProduct := func(data string) product.Product {
		t.Helper()
		var item product.Product
		if json.Unmarshal(f.call(201, "POST", products, merchantToken, data).Body.Bytes(), &item) != nil || !isID(item.ID) {
			t.Fatal("could not initialize a catalog product")
		}
		return item
	}
	coffee := createProduct(`{"name":"Go coffee","price":1999,"status":"active"}`)
	tea := createProduct(`{"name":"Go tea","price":999,"status":"active"}`)
	draft := createProduct(`{"name":"Go draft","price":10}`)
	var variant product.Variant
	if json.Unmarshal(f.call(201, "POST", products+"/"+coffee.ID+"/variants", merchantToken,
		`{"name":"Go large","price":2500}`).Body.Bytes(), &variant) != nil || !isID(variant.ID) {
		t.Fatal("could not initialize a catalog variant")
	}
	f.call(401, "GET", api, "", "")
	f.call(400, "POST", api, buyer, `{"items":[]}`)
	f.call(400, "POST", api, buyer, fmt.Sprintf(`{"items":[{"productId":%q,"name":"Go forged","quantity":1,"price":"1"}]}`, tea.ID))
	f.call(400, "POST", api, buyer, fmt.Sprintf(`{"items":[{"productId":%q,"name":"Go forged","quantity":1,"price":0}],"tax":-1}`, tea.ID))
	f.call(400, "POST", api, buyer, fmt.Sprintf(`{"items":[{"productId":%q,"name":"Go forged","quantity":1,"price":0}]}`, draft.ID))
	f.call(400, "POST", api, buyer, fmt.Sprintf(`{"items":[{"productId":%q,"variantId":%q,"name":"Go forged","quantity":1,"price":0}]}`, tea.ID, variant.ID))
	if count, err := store.Count(t.Context(), "orders", []database.Condition{{Field: "userId", Operator: database.Equal, Value: buyerID}}); err != nil || count != 0 {
		t.Fatal("failed catalog lookups persisted incomplete orders")
	}

	newOrder := func() order.Order {
		t.Helper()
		data := fmt.Sprintf(`{"items":[{"productId":%q,"name":"Go forged tea","price":0,"quantity":1},
			{"productId":%q,"variantId":%q,"name":"Go forged coffee","price":0,"quantity":2}],
			"shippingAddress":{"line1":"Go fixture lane","city":"Tallinn","postalCode":"10101","country":"EE"},
			"tax":9999,"shipping":9999,"discount":9999,"paymentId":"go-unverified-reference"}`, tea.ID, coffee.ID, variant.ID)
		var result order.Order
		if json.Unmarshal(f.call(201, "POST", api, buyer, data).Body.Bytes(), &result) != nil || !isID(result.ID) || result.UserID != buyerID ||
			result.Status != order.Pending || result.Subtotal != 5999 || result.Total != 6261.5 || result.Tax != 62.5 || result.Shipping != 300 ||
			result.Discount != 100 || result.PaymentID != nil || result.ShippingAddress == nil || result.ShippingAddress.Country != "EE" ||
			len(result.Items) != 2 || result.Items[0].Name != tea.Name || result.Items[0].Price != 999 || result.Items[1].Price != 2500 ||
			result.Items[1].VariantID == nil || *result.Items[1].VariantID != variant.ID {
			t.Fatal("order did not retain the authoritative prices, fees, address, and line ordering")
		}
		return result
	}
	placed := newOrder()
	path := api + "/" + placed.ID
	f.call(403, "GET", path, outsider, "")
	f.call(403, "GET", path+"/history", merchantToken, "")
	f.call(403, "POST", path+"/cancel", outsider, "")
	f.call(403, "PUT", path+"/status", buyer, `{"status":"confirmed"}`)
	f.call(403, "PUT", path+"/status", merchantToken, `{"status":"confirmed"}`)
	f.call(403, "POST", path+"/refund", buyer, "")
	f.call(400, "PUT", path+"/status", buyer, `{"status":"unknown"}`)
	for _, body := range []string{`{"status":42}`, `{"status":true}`, `{"status":["confirmed"]}`, `{}`} {
		var failure struct{ ErrorKey string }
		response := f.call(400, "PUT", path+"/status", buyer, body)
		if json.Unmarshal(response.Body.Bytes(), &failure) != nil || failure.ErrorKey != "order.error.invalidStatus" {
			t.Fatal("an invalid status did not return the published order status error")
		}
	}
	f.call(404, "GET", api+"/"+uuid.New(), buyer, "")
	var page order.Page
	if json.Unmarshal(f.call(200, "GET", api+"?status=pending&limit=1", buyer, "").Body.Bytes(), &page) != nil ||
		page.Total != 1 || page.Page != 1 || page.Limit != 1 || len(page.Data) != 1 || page.Data[0].Items[0].ProductID != tea.ID {
		t.Fatal("filtered buyer listing did not include orders in submitted line order")
	}
	if json.Unmarshal(f.call(200, "GET", api, outsider, "").Body.Bytes(), &page) != nil || page.Total != 0 || page.Data == nil || len(page.Data) != 0 {
		t.Fatal("buyer orders leaked to another account")
	}

	merchantEnabled.Store(true)
	f.call(409, "PUT", path+"/status", merchantToken, `{"status":"shipped"}`)
	f.call(200, "PUT", path+"/status", merchantToken, `{"status":"confirmed","metadata":{"ref":"go-confirmed"}}`)
	f.call(403, "POST", path+"/cancel", buyer, `{"reason":"go-denied"}`)
	for _, next := range []order.Status{order.Processing, order.Shipped, order.Delivered} {
		f.call(200, "PUT", path+"/status", merchantToken, fmt.Sprintf(`{"status":%q}`, next))
	}
	f.call(400, "POST", path+"/refund", merchantToken, `{"amount":6262}`)
	var refund order.Refund
	if json.Unmarshal(f.call(200, "POST", path+"/refund", merchantToken, `{"amount":101.25,"reason":"go-refund"}`).Body.Bytes(), &refund) != nil ||
		refund.Amount != 101.25 || refund.OrderID != placed.ID || refund.Status != order.Refunded || refund.RefundedAt == "" {
		t.Fatal("refund status, amount, and identifier did not match persisted data")
	}
	f.call(409, "POST", path+"/refund", merchantToken, "")
	for _, legacy := range []struct {
		status order.Status
		value  string
	}{{order.Processing, `["go-legacy-event"]`}, {order.Shipped, `null`}} {
		_, err := pool.Exec(t.Context(), `UPDATE "order_events" SET "metadata" = $1 WHERE "orderId" = $2 AND "status" = $3`,
			legacy.value, placed.ID, string(legacy.status))
		if err != nil {
			t.Fatal("could not seed legacy order event metadata")
		}
	}
	var history []order.Event
	if json.Unmarshal(f.call(200, "GET", path+"/history", buyer, "").Body.Bytes(), &history) != nil ||
		len(history) != 6 || history[0].Status != order.Pending || !strings.Contains(string(history[1].Metadata), "go-confirmed") ||
		history[5].Status != order.Refunded || !strings.Contains(string(history[5].Metadata), "go-refund") {
		t.Fatal("order event history was missing, out of order, or duplicated")
	}
	if len(history[2].Metadata) != 0 || len(history[3].Metadata) != 0 {
		t.Fatal("legacy non-object metadata was exposed in the order history")
	}
	cancelled := newOrder()
	f.call(200, "POST", api+"/"+cancelled.ID+"/cancel", buyer, "")
	f.call(403, "POST", api+"/"+cancelled.ID+"/cancel", buyer, "")

	t.Run("concurrent order transition", func(t *testing.T) {
		orderID := newOrder().ID
		var wg sync.WaitGroup
		var successes atomic.Int32
		for range 8 {
			wg.Go(func() {
				_, err := svc.UpdateStatus(t.Context(), merchantID, orderID, order.Confirmed, nil)
				var conflict *order.TransitionError
				if err == nil {
					successes.Add(1)
				} else if !errors.As(err, &conflict) {
					t.Error("parallel status transition returned an unexpected error")
				}
			})
		}
		wg.Wait()
		events, err := svc.History(t.Context(), buyerID, orderID)
		if err != nil || len(events) != 2 || successes.Load() != 1 {
			t.Fatal("parallel status transitions wrote duplicate audit entries")
		}
	})
	t.Run("rollback on line write failure", func(t *testing.T) {
		before := map[string]int64{}
		for _, table := range []string{"orders", "order_items", "order_events"} {
			var err error
			if before[table], err = store.Count(t.Context(), table, nil); err != nil {
				t.Fatal("could not measure baseline order rows")
			}
		}
		if _, err := pool.Exec(t.Context(), `CREATE UNIQUE INDEX "test_go_one_product_per_order" ON "order_items" ("orderId", "productId")`); err != nil {
			t.Fatal("could not add the test fixture's line-write constraint")
		}
		line := fmt.Sprintf(`{"productId":%q,"name":"Go coffee","price":0,"quantity":1}`, coffee.ID)
		f.call(500, "POST", api, buyer, `{"items":[`+line+`,`+line+`]}`)
		for table, initial := range before {
			if count, err := store.Count(t.Context(), table, nil); err != nil || count != initial {
				t.Fatalf("failed line write changed %s", table)
			}
		}
	})
}

func TestOrdersContractEdgeCases(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-orders-edge.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	access := custom.New(custom.Config{})
	var merchantID string
	merchant := func(_ context.Context, actor, _ string, buyer string) bool {
		return actor == merchantID && actor != buyer
	}
	f := newResourceFixture(t, Config{
		Database: pool, Permissions: access, OrderMerchant: merchant,
		Resources: []Resource{ResourceUser, ResourceProduct, ResourceOrder},
	})
	buyer, _ := f.signup("order-edge-buyer")
	merchantToken, mID := f.signup("order-edge-merchant")
	merchantID = mID
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{
		Name:        "order-edge-catalog",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "product"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+merchantID, role.Name, "") != nil {
		t.Fatal(err)
	}
	var prod product.Product
	if err := json.Unmarshal(f.call(201, "POST", "/api/products", merchantToken, `{"name":"Lamp","price":5000,"status":"active"}`).Body.Bytes(), &prod); err != nil {
		t.Fatal(err)
	}

	place := func() order.Order {
		t.Helper()
		var o order.Order
		body := fmt.Sprintf(`{"items":[{"productId":%q,"name":"Lamp","price":50.005,"quantity":1}],"billingAddress":{"line1":"10 Main","city":"NYC","postalCode":"10001","country":"US"},"notes":"Leave at door"}`, prod.ID)
		if err := json.Unmarshal(f.call(201, "POST", "/api/orders", buyer, body).Body.Bytes(), &o); err != nil {
			t.Fatal(err)
		}
		return o
	}

	// BillingAddress & Notes round-trip, merchant can cancel confirmed order with reason.
	o1 := place()
	if o1.BillingAddress == nil || o1.BillingAddress.City != "NYC" || o1.Notes == nil || *o1.Notes != "Leave at door" {
		t.Fatalf("billingAddress/notes did not round-trip: %+v", o1)
	}
	f.call(200, "PUT", "/api/orders/"+o1.ID+"/status", merchantToken, `{"status":"confirmed"}`)
	var cancelled order.Order
	if err := json.Unmarshal(f.call(200, "POST", "/api/orders/"+o1.ID+"/cancel", merchantToken, `{"reason":"out of stock"}`).Body.Bytes(), &cancelled); err != nil || cancelled.Status != order.Cancelled {
		t.Fatalf("merchant could not cancel confirmed order: %+v", cancelled)
	}
	// Re-cancelling a cancelled order as merchant returns 409 order.error.cannotCancel.
	if resp := f.call(409, "POST", "/api/orders/"+o1.ID+"/cancel", merchantToken, ""); !strings.Contains(resp.Body.String(), `"errorKey":"order.error.cannotCancel"`) {
		t.Fatalf("cancelling cancelled order returned %s", resp.Body.String())
	}
	var hist []order.Event
	if err := json.Unmarshal(f.call(200, "GET", "/api/orders/"+o1.ID+"/history", buyer, "").Body.Bytes(), &hist); err != nil || len(hist) != 3 || !strings.Contains(string(hist[2].Metadata), "out of stock") {
		t.Fatalf("cancel reason missing in history: %+v", hist)
	}

	// Merchant cannot cancel shipped order (409 cannotCancel), cannot refund shipped order (409 cannotRefund).
	o2 := place()
	for _, st := range []order.Status{order.Confirmed, order.Processing, order.Shipped} {
		f.call(200, "PUT", "/api/orders/"+o2.ID+"/status", merchantToken, fmt.Sprintf(`{"status":%q}`, st))
	}
	if resp := f.call(409, "POST", "/api/orders/"+o2.ID+"/cancel", merchantToken, ""); !strings.Contains(resp.Body.String(), `"errorKey":"order.error.cannotCancel"`) {
		t.Fatalf("cancelling shipped order returned %s", resp.Body.String())
	}
	if resp := f.call(409, "POST", "/api/orders/"+o2.ID+"/refund", merchantToken, ""); !strings.Contains(resp.Body.String(), `"errorKey":"order.error.cannotRefund"`) {
		t.Fatalf("refunding shipped order returned %s", resp.Body.String())
	}

	// Deliver o2, test invalid refund amounts (0, negative, string, 0.004 -> 0), then half-up partial refund 10.005 -> 10.01.
	f.call(200, "PUT", "/api/orders/"+o2.ID+"/status", merchantToken, `{"status":"delivered"}`)
	for _, bad := range []string{`{"amount":0}`, `{"amount":-5}`, `{"amount":"10"}`, `{"amount":0.004}`} {
		if resp := f.call(400, "POST", "/api/orders/"+o2.ID+"/refund", merchantToken, bad); !strings.Contains(resp.Body.String(), `"errorKey":"order.error.invalidRefundAmount"`) {
			t.Fatalf("invalid refund %s returned %s", bad, resp.Body.String())
		}
	}
	var partial order.Refund
	if err := json.Unmarshal(f.call(200, "POST", "/api/orders/"+o2.ID+"/refund", merchantToken, `{"amount":10.005}`).Body.Bytes(), &partial); err != nil || partial.Amount != 10.01 {
		t.Fatalf("half-up partial refund mismatch: %+v", partial)
	}

	// Deliver o3, full refund with empty body defaults to order.Total.
	o3 := place()
	for _, st := range []order.Status{order.Confirmed, order.Processing, order.Shipped, order.Delivered} {
		f.call(200, "PUT", "/api/orders/"+o3.ID+"/status", merchantToken, fmt.Sprintf(`{"status":%q}`, st))
	}
	var full order.Refund
	if err := json.Unmarshal(f.call(200, "POST", "/api/orders/"+o3.ID+"/refund", merchantToken, "").Body.Bytes(), &full); err != nil || full.Amount != o3.Total || full.Status != order.Refunded {
		t.Fatalf("default full refund mismatch: %+v (want %v)", full, o3.Total)
	}

	// Pagination across multiple orders.
	var p2 order.Page
	if err := json.Unmarshal(f.call(200, "GET", "/api/orders?page=2&limit=2", buyer, "").Body.Bytes(), &p2); err != nil || p2.Total != 3 || p2.Page != 2 || p2.Limit != 2 || len(p2.Data) != 1 {
		t.Fatalf("order pagination page 2 mismatch: %+v", p2)
	}

	// Chunked empty body (ContentLength == -1 with 0 bytes) succeeds on POST /api/orders/{id}/cancel.
	o4 := place()
	cancelReq := httptest.NewRequest("POST", "/api/orders/"+o4.ID+"/cancel", io.NopCloser(strings.NewReader("")))
	cancelReq.ContentLength = -1
	cancelReq.Header.Set("Authorization", "Bearer "+buyer)
	cancelRec := httptest.NewRecorder()
	f.runtime.ServeHTTP(cancelRec, cancelReq)
	if cancelRec.Code != 200 || !strings.Contains(cancelRec.Body.String(), `"status":"cancelled"`) {
		t.Fatalf("chunked empty body cancel failed: %d %s", cancelRec.Code, cancelRec.Body.String())
	}
}
