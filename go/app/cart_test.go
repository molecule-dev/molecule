package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/bonds/ratelimit/memory"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/core/ratelimit"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/cart"
	"github.com/molecule-dev/molecule/go/resources/product"
)

func TestSQLiteCartHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-cart.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	cartHTTP(t, pool)
}

func TestPostgreSQLCartHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	t.Cleanup(func() { _ = pool.Close() })
	cartHTTP(t, pool)
}

func cartHTTP(t *testing.T, pool database.Pool) {
	const entries = "/api/cart"
	const catalog = "/api/products"
	access := custom.New(custom.Config{})
	limiter, err := memory.New(memory.Config{Options: ratelimit.Options{Limits: ratelimit.Limits{Max: 3, Window: time.Minute}}})
	if err != nil {
		t.Fatal("could not configure Cart coupon rate limits")
	}
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, RateLimiter: limiter,
		Resources: []Resource{ResourceUser, ResourceProduct, ResourceCart}})
	owner, id := f.signup("go-cart-owner")
	outsider, foreignID := f.signup("go-cart-outsider")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-cart-catalog-managers",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "product"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+id, role.Name, "") != nil {
		t.Fatal("catalog management policy could not be assigned")
	}
	item := func(response []byte) product.Product {
		t.Helper()
		var value product.Product
		if err := json.Unmarshal(response, &value); err != nil || !isID(value.ID) {
			t.Fatal("product did not return its identity")
		}
		return value
	}
	read := func(body []byte) cart.Cart {
		t.Helper()
		var value cart.Cart
		if err := json.Unmarshal(body, &value); err != nil || !isID(value.ID) || value.Items == nil || value.UpdatedAt == "" {
			t.Fatal("shopping cart did not return its expected wire shape")
		}
		return value
	}
	current := func(token string) cart.Cart {
		t.Helper()
		return read(f.call(200, "GET", entries, token, "").Body.Bytes())
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	if anonymous := f.call(401, "GET", entries, "", ""); !strings.Contains(anonymous.Body.String(), `"errorKey":"resource.error.unauthorized"`) {
		t.Fatal("Cart omitted the standard resource authentication error")
	}
	if empty := f.call(200, "GET", entries+"/summary", outsider, ""); empty.Body.String() != `{"itemCount":0,"uniqueItems":0,"subtotal":0,"total":0}` {
		t.Fatal("cart summary did not return its empty snapshot")
	}
	f.call(204, "DELETE", entries, outsider, "")
	if count, err := store.Count(t.Context(), "carts", []database.Condition{{Field: "userId", Operator: database.Equal, Value: foreignID}}); err != nil || count != 0 {
		t.Fatal("empty cart operations created a cart unexpectedly")
	}
	if got := current(owner); got.UserID != id || len(got.Items) != 0 || got.Total != 0 {
		t.Fatal("owner's initial cart did not preserve the empty response")
	}
	base := item(f.call(201, "POST", catalog, owner, `{"name":"Go coffee","price":1999,"status":"active","imageUrl":"https://example.com/go-catalog-image"}`).Body.Bytes())
	inactive := item(f.call(201, "POST", catalog, owner, `{"name":"Go draft","price":55}`).Body.Bytes())
	euros := item(f.call(201, "POST", catalog, owner, `{"name":"Go euro","price":777,"status":"active","currency":"EUR"}`).Body.Bytes())
	var variant product.Variant
	if err := json.Unmarshal(f.call(201, "POST", catalog+"/"+base.ID+"/variants", owner, `{"name":"Go large","price":2500}`).Body.Bytes(), &variant); err != nil ||
		!isID(variant.ID) {
		t.Fatal("variant fixture could not initialize")
	}
	itemPath := entries + "/items"
	f.call(400, "POST", itemPath, owner, `{"quantity":1}`)
	f.call(400, "POST", itemPath, owner, fmt.Sprintf(`{"productId":%q,"quantity":1.5}`, base.ID))
	if response := f.call(400, "POST", itemPath, owner, fmt.Sprintf(`{"productId":%q,"Quantity":1}`, base.ID)); !strings.Contains(response.Body.String(), `"cart.error.itemRequired"`) {
		t.Fatal("a differently cased quantity field was treated as the requested field")
	}
	if response := f.call(400, "POST", itemPath, owner, fmt.Sprintf(`{"productId":%q,"quantity":1,"metadata":[]}`, base.ID)); !strings.Contains(response.Body.String(), `"cart.error.itemRequired"`) {
		t.Fatal("a non-object cart metadata field was accepted")
	}
	f.call(404, "POST", itemPath, owner, fmt.Sprintf(`{"productId":%q,"quantity":1}`, inactive.ID))
	f.call(400, "POST", itemPath, owner, fmt.Sprintf(`{"productId":%q,"quantity":1}`, euros.ID))
	f.call(404, "POST", itemPath, owner, fmt.Sprintf(`{"productId":%q,"variantId":%q,"quantity":1}`, base.ID, uuid.New()))
	body := fmt.Sprintf(`{"productId":%q,"quantity":2.0,"price":0,"name":"Go forged","image":"go-forged","metadata":{"intent":"go-fixture"}}`, base.ID)
	added := read(f.call(201, "POST", itemPath, owner, body).Body.Bytes())
	if added.Subtotal != 39.98 || added.Total != 39.98 || len(added.Items) != 1 || added.Items[0].Price != 19.99 ||
		added.Items[0].Name != base.Name || added.Items[0].Image == nil || *added.Items[0].Image != *base.ImageURL || added.Items[0].Metadata == nil {
		t.Fatal("cart accepted client pricing or lost the authoritative product details")
	}
	lineID := added.Items[0].ID
	body = fmt.Sprintf(`{"productId":%q,"variantId":%q,"quantity":1e0,"metadata":null}`, base.ID, variant.ID)
	added = read(f.call(201, "POST", itemPath, owner, body).Body.Bytes())
	if added.Total != 64.98 || len(added.Items) != 2 || added.Items[1].VariantID == nil || *added.Items[1].VariantID != variant.ID ||
		added.Items[1].Price != 25 || added.Items[1].Name != "Go coffee — Go large" {
		t.Fatal("variant and base cart rows were conflated or priced incorrectly")
	}
	if count, err := store.Count(t.Context(), "cart_items", []database.Condition{
		{Field: "id", Operator: database.Equal, Value: added.Items[1].ID},
		{Field: "metadata", Operator: database.IsNull},
	}); err != nil || count != 1 {
		t.Fatal("null metadata should be absent in the stored row")
	}
	current(outsider)
	f.call(404, "PUT", itemPath+"/"+lineID, outsider, `{"quantity":1}`)
	f.call(404, "DELETE", itemPath+"/"+lineID, outsider, "")
	f.call(400, "PUT", itemPath+"/"+lineID, owner, `{"quantity":0}`)
	f.call(400, "PUT", itemPath+"/"+lineID, owner, `{"quantity":"2"}`)
	f.call(400, "PUT", itemPath+"/"+lineID, owner, `{"quantity":2147483648}`)
	f.call(400, "POST", entries+"/coupon", owner, `{"Code":"go-invalid"}`)
	f.call(404, "POST", entries+"/coupon", owner, `{"code":"go-invalid"}`)
	if _, err := store.Create(t.Context(), "coupons", database.Record{"id": uuid.New(), "code": "go-twenty",
		"type": "percentage", "value": "20.00", "active": true}); err != nil {
		t.Fatal("trusted coupon fixture could not initialize")
	}
	coupon := f.call(http.StatusOK, "POST", entries+"/coupon", owner, `{"code":"go-twenty","value":100}`)
	if headers := coupon.Header(); headers.Get("RateLimit-Limit") != "3" || headers.Get("RateLimit-Remaining") != "0" || headers.Get("RateLimit-Reset") == "" {
		t.Fatal("Cart did not return the configured coupon budget")
	}
	discount := read(coupon.Body.Bytes())
	if discount.Coupon == nil || discount.Coupon.Value != 20 || discount.Discount != 13 || discount.Total != 51.98 {
		t.Fatal("cart did not round and apply only the trusted coupon value")
	}
	if _, err := store.UpdateByID(t.Context(), "carts", discount.ID, database.Record{
		"coupon": `{"code":"go-legacy-twenty","type":"percentage","value":"20.00"}`,
	}); err != nil {
		t.Fatal("could not restore the legacy coupon row")
	}
	legacyBody := f.call(200, "GET", entries, owner, "").Body.Bytes()
	legacy := read(legacyBody)
	if legacy.Coupon == nil || legacy.Coupon.Value != 20 || legacy.Discount != 13 || legacy.Total != 51.98 ||
		!strings.Contains(string(legacyBody), `"value":"20.00"`) {
		t.Fatal("cart lost the value or wire representation of a legacy coupon")
	}
	throttled := f.call(http.StatusTooManyRequests, "POST", entries+"/coupon", owner, `{"code":"go-twenty"}`)
	if throttled.Header().Get("Retry-After") == "" || !strings.Contains(throttled.Body.String(), `"errorKey":"rateLimit.error.tooManyRequests"`) {
		t.Fatal("Cart did not report the standard rate-limit rejection")
	}
	if independent := f.call(http.StatusNotFound, "POST", entries+"/coupon", outsider, `{"code":"go-invalid"}`); independent.Header().Get("RateLimit-Remaining") != "2" {
		t.Fatal("one Cart owner exhausted another owner's coupon budget")
	}
	if reverted := read(f.call(200, "DELETE", entries+"/coupon", owner, "").Body.Bytes()); reverted.Coupon != nil || reverted.Total != 64.98 {
		t.Fatal("removing the coupon did not restore the normal total")
	}
	if quantity := read(f.call(200, "PUT", itemPath+"/"+lineID, owner, `{"quantity":3e0}`).Body.Bytes()); quantity.Subtotal != 84.97 {
		t.Fatal("unit cents and quantity did not produce the exact monetary total")
	}

	pricing, err := catalogCartPricing("")
	if err != nil {
		t.Fatal(err)
	}
	service, err := cart.New(store, pricing, nil)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	const workers = 8
	for range workers {
		wg.Go(func() {
			quantity := int64(1)
			if _, err := service.Add(t.Context(), id, cart.AddInput{ProductID: base.ID, Quantity: &quantity}); err != nil {
				t.Error("parallel add failed")
			}
		})
	}
	wg.Wait()
	combined := current(owner)
	if len(combined.Items) != 2 || combined.Items[0].ID != lineID || combined.Items[0].Quantity != workers+3 {
		t.Fatal("parallel cart operations lost items, duplicates or quantities")
	}
	if count, err := store.Count(t.Context(), "carts", []database.Condition{{Field: "userId", Operator: database.Equal, Value: id}}); err != nil || count != 1 {
		t.Fatal("parallel cart operations created duplicate carts")
	}
	f.call(200, "DELETE", itemPath+"/"+lineID, owner, "")
	f.call(204, "DELETE", entries, owner, "")
	if cleared := current(owner); cleared.Total != 0 || cleared.Coupon != nil || len(cleared.Items) != 0 {
		t.Fatal("clear cart did not remove the items and coupon atomically")
	}
	seed := read(f.call(201, "POST", itemPath, owner, fmt.Sprintf(`{"productId":%q,"quantity":1}`, base.ID)).Body.Bytes())
	if len(seed.Items) != 1 {
		t.Fatal("could not seed the isolated quantity rejection fixture")
	}
	blockCartQuantityUpdate(t, pool)
	response := f.call(500, "PUT", itemPath+"/"+seed.Items[0].ID, owner, `{"quantity":2}`)
	items := current(owner).Items
	if response.Body.String() != `{"error":"Failed to update cart item","errorKey":"cart.error.updateFailed"}` || len(items) != 1 || items[0].Quantity != 1 {
		t.Fatal("a database rejection changed the cart or leaked a private update diagnostic")
	}
}

func blockCartQuantityUpdate(t *testing.T, pool database.Pool) {
	t.Helper()
	statements := []string{`CREATE TRIGGER "go-cart-reject-quantity" BEFORE UPDATE OF "quantity" ON "cart_items"
		BEGIN SELECT RAISE(ABORT, 'go-private-quantity-rejection'); END`}
	if _, postgresqlPool := pool.(*postgresql.Pool); postgresqlPool {
		statements = []string{
			`CREATE FUNCTION "go-cart-reject-quantity"() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'go-private-quantity-rejection'; END; $$`,
			`CREATE TRIGGER "go-cart-reject-quantity" BEFORE UPDATE OF "quantity" ON "cart_items"
			FOR EACH ROW EXECUTE FUNCTION "go-cart-reject-quantity"()`,
		}
	}
	for _, statement := range statements {
		if _, err := pool.Exec(t.Context(), statement); err != nil {
			t.Fatal("could not install the isolated cart rejection fixture")
		}
	}
}

func TestCartContractEdgeCases(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-cart-edge.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	access := custom.New(custom.Config{})
	limiter, err := memory.New(memory.Config{Options: ratelimit.Options{Limits: ratelimit.Limits{Max: 20, Window: time.Minute}}})
	if err != nil {
		t.Fatal(err)
	}
	f := newResourceFixture(t, Config{
		Database: pool, Permissions: access, RateLimiter: limiter,
		Resources: []Resource{ResourceUser, ResourceProduct, ResourceCart},
	})
	owner, ownerID := f.signup("cart-edge-owner")
	fresh, _ := f.signup("cart-edge-fresh")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{
		Name:        "cart-edge-catalog",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "product"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+ownerID, role.Name, "") != nil {
		t.Fatal(err)
	}
	var prod product.Product
	if err := json.Unmarshal(f.call(201, "POST", "/api/products", owner, `{"name":"Widget","price":1000,"status":"active"}`).Body.Bytes(), &prod); err != nil {
		t.Fatal(err)
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)

	// Operations on a user with no cart yet return 404 cart.error.notFound.
	for _, tc := range []struct {
		method, path, body string
	}{
		{"PUT", "/api/cart/items/" + uuid.New(), `{"quantity":2}`},
		{"DELETE", "/api/cart/items/" + uuid.New(), ""},
		{"DELETE", "/api/cart/coupon", ""},
	} {
		resp := f.call(404, tc.method, tc.path, fresh, tc.body)
		if !strings.Contains(resp.Body.String(), `"errorKey":"cart.error.notFound"`) {
			t.Fatalf("%s %s without cart returned %s", tc.method, tc.path, resp.Body.String())
		}
	}

	// Negative or out-of-range price hints return 400 cart.error.invalidPrice.
	for _, body := range []string{
		fmt.Sprintf(`{"productId":%q,"quantity":1,"price":-0.01}`, prod.ID),
		fmt.Sprintf(`{"productId":%q,"quantity":1,"price":100000000}`, prod.ID),
	} {
		resp := f.call(400, "POST", "/api/cart/items", owner, body)
		if !strings.Contains(resp.Body.String(), `"errorKey":"cart.error.invalidPrice"`) {
			t.Fatalf("expected invalidPrice for %s, got %s", body, resp.Body.String())
		}
	}

	// Add item, verify malformed itemId returns 404 itemNotFound.
	var current cart.Cart
	if err := json.Unmarshal(f.call(201, "POST", "/api/cart/items", owner, fmt.Sprintf(`{"productId":%q,"quantity":2}`, prod.ID)).Body.Bytes(), &current); err != nil {
		t.Fatal(err)
	}
	if resp := f.call(404, "DELETE", "/api/cart/items/not-a-uuid", owner, ""); !strings.Contains(resp.Body.String(), `"errorKey":"cart.error.itemNotFound"`) {
		t.Fatalf("malformed itemId returned %s", resp.Body.String())
	}

	// Quantity overflow on merge returns 400 cart.error.invalidQuantity.
	overflowResp := f.call(400, "POST", "/api/cart/items", owner, fmt.Sprintf(`{"productId":%q,"quantity":2147483647}`, prod.ID))
	if !strings.Contains(overflowResp.Body.String(), `"errorKey":"cart.error.invalidQuantity"`) {
		t.Fatalf("quantity overflow returned %s", overflowResp.Body.String())
	}

	// Inactive coupon returns 404; fixed coupon clamps discount to subtotal; replacing coupon works; summary reflects totals.
	for _, rec := range []database.Record{
		{"id": uuid.New(), "code": "INACTIVE", "type": "fixed", "value": "5.00", "active": false},
		{"id": uuid.New(), "code": "FIXED50", "type": "fixed", "value": "50.00", "active": true},
		{"id": uuid.New(), "code": "FIXED5", "type": "fixed", "value": "5.00", "active": true},
	} {
		if _, err := store.Create(t.Context(), "coupons", rec); err != nil {
			t.Fatal(err)
		}
	}
	if resp := f.call(404, "POST", "/api/cart/coupon", owner, `{"code":"INACTIVE"}`); !strings.Contains(resp.Body.String(), `"errorKey":"cart.error.couponNotFound"`) {
		t.Fatalf("inactive coupon accepted or wrong error: %s", resp.Body.String())
	}
	if err := json.Unmarshal(f.call(200, "POST", "/api/cart/coupon", owner, `{"code":"FIXED50"}`).Body.Bytes(), &current); err != nil {
		t.Fatal(err)
	}
	if current.Subtotal != 20 || current.Discount != 20 || current.Total != 0 {
		t.Fatalf("fixed coupon did not clamp to subtotal: %+v", current)
	}
	// Replace coupon with FIXED5.
	if err := json.Unmarshal(f.call(200, "POST", "/api/cart/coupon", owner, `{"code":"FIXED5"}`).Body.Bytes(), &current); err != nil {
		t.Fatal(err)
	}
	if current.Coupon == nil || current.Coupon.Code != "FIXED5" || current.Discount != 5 || current.Total != 15 {
		t.Fatalf("coupon replacement mismatch: %+v", current)
	}
	var summary cart.Summary
	if err := json.Unmarshal(f.call(200, "GET", "/api/cart/summary", owner, "").Body.Bytes(), &summary); err != nil {
		t.Fatal(err)
	}
	if summary.ItemCount != 2 || summary.UniqueItems != 1 || summary.Subtotal != 20 || summary.Total != 15 {
		t.Fatalf("summary with discount mismatch: %+v", summary)
	}
}
