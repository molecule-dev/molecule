package app

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/cart"
	"github.com/molecule-dev/molecule/go/resources/product"
)

func TestPublishedCartSharesPostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_CART_NODE_DIR")
	if fixture == "" {
		t.Skip("set MOLECULE_TEST_CART_NODE_DIR to the pinned npm fixture")
	}
	for _, schema := range []string{"go-schema", "typescript-schema"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedCart(t, fixture, schema == "typescript-schema") })
	}
}

func verifyPublishedCart(t *testing.T, fixture string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated PostgreSQL cart database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		for _, name := range []string{"carts.sql", "cart_coupons.sql"} {
			schema, err := os.ReadFile(filepath.Join(fixture, "node_modules", "@molecule", "api-resource-cart", "src", "__setup__", name))
			if err != nil {
				t.Fatal("could not read the published Cart schema")
			}
			if _, err := pool.Exec(t.Context(), string(schema)); err != nil {
				t.Fatal("could not initialize the published Cart schema")
			}
		}
	}
	access := custom.New(custom.Config{})
	app := newResourceFixture(t, Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceProduct, ResourceCart}})
	goToken, goOwner := app.signup("go-cart-shared-owner")
	tsToken, tsOwner := app.signup("go-cart-shared-typescript")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{
		Name: "go-cart-shared-manager", Permissions: []permissions.Permission{{Action: "manage", Resource: "product"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+goOwner, role.Name, "") != nil {
		t.Fatal("could not authorize the fixture catalog manager")
	}
	const title = "Go published cart certificate"
	var item product.Product
	productBody := app.call(201, "POST", "/api/products", goToken, `{"name":"`+title+`","price":1999,"status":"active"}`).Body.Bytes()
	if json.Unmarshal(productBody, &item) != nil || item.ID == "" {
		t.Fatal("could not create the authoritative fixture price")
	}
	const route = "/api/cart"
	create := fmt.Sprintf(`{"productId":%q,"quantity":2,"metadata":{"note":"go–fixture"}}`, item.ID)
	original := app.call(201, "POST", route+"/items", goToken, create).Body.Bytes()
	var initial cart.Cart
	if json.Unmarshal(original, &initial) != nil || len(initial.Items) != 1 {
		t.Fatal("Go Cart did not create its first shared item")
	}
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	if _, err := store.Create(t.Context(), "coupons", database.Record{"code": "go-shared-twenty",
		"type": "percentage", "value": "20.00", "active": true}); err != nil {
		t.Fatal("could not create a shared coupon with database-generated identity")
	}
	callPublished := func(ctx context.Context, action string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedCartProbe, action, goOwner, tsOwner, item.ID, initial.Items[0].ID, title)
		cmd.Dir = fixture
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
		return cmd.Output()
	}
	run := func(action string, result any) {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		output, err := callPublished(ctx, action)
		if err != nil || json.Unmarshal(output, result) != nil {
			t.Fatalf("the published Cart handlers did not finish the %s operation", action)
		}
	}
	var reference struct {
		Initial, Discount, Summary, Created map[string]any
		Rejected                            []map[string]any
	}
	run("exchange", &reference)
	match := func(actual []byte, expected map[string]any, operation string) {
		t.Helper()
		var value map[string]any
		if json.Unmarshal(actual, &value) != nil || !reflect.DeepEqual(value, expected) {
			t.Fatalf("Go and TypeScript cart bodies differ for %s", operation)
		}
	}
	match(original, reference.Initial, "Go cart creation")
	baseBody := fmt.Sprintf(`"productId":%q,"quantity":1`, item.ID)
	invalidBodies := []string{baseBody + `,"price":-1`, baseBody + `,"price":"19.99"`, baseBody + `,"name":""`, baseBody + `,"image":123`,
		baseBody + `,"metadata":[]`, baseBody + `,"variantId":123`, fmt.Sprintf(`"productId":%q,"quantity":null`, item.ID), `"productId":null,"quantity":1`}
	if len(reference.Rejected) != len(invalidBodies) {
		t.Fatal("the published Cart provider omitted its invalid item responses")
	}
	for index, body := range invalidBodies {
		match(app.call(400, "POST", route+"/items", goToken, "{"+body+"}").Body.Bytes(), reference.Rejected[index], "invalid cart item input")
	}
	match(app.call(200, "GET", route, goToken, "").Body.Bytes(), reference.Discount, "TypeScript coupon and quantity")
	match(app.call(200, "GET", route+"/summary", goToken, "").Body.Bytes(), reference.Summary, "cart summary")
	match(app.call(200, "GET", route, tsToken, "").Body.Bytes(), reference.Created, "TypeScript cart creation")
	if _, err := store.UpdateByID(t.Context(), "carts", initial.ID, database.Record{
		"coupon": `{"code":"go-shared-legacy","type":"percentage","value":"20.00"}`,
	}); err != nil {
		t.Fatal("could not initialize the shared legacy coupon")
	}
	var legacy map[string]any
	run("legacy", &legacy)
	match(app.call(200, "GET", route, goToken, "").Body.Bytes(), legacy, "legacy quoted coupon")
	app.call(200, "DELETE", route+"/coupon", goToken, "")
	app.call(200, "DELETE", route+"/items/"+initial.Items[0].ID, goToken, "")
	app.call(204, "DELETE", route, tsToken, "")
	var verified bool
	run("confirm", &verified)
	if !verified {
		t.Fatal("TypeScript did not see Go's deletion and clear side effects")
	}
	price, err := catalogCartPricing("")
	if err != nil {
		t.Fatal(err)
	}
	service, err := cart.New(store, price, nil)
	if err != nil {
		t.Fatal(err)
	}
	if session, err := service.Get(t.Context(), "go-cart-external-subject"); err != nil || session.UserID != "go-cart-external-subject" {
		t.Fatal("Cart did not preserve a trusted external session subject")
	}
	verifySharedCartLock(t, pool, store, price, goOwner, item.ID, callPublished)
	var before cart.Cart
	if json.Unmarshal(app.call(200, "GET", route, goToken, "").Body.Bytes(), &before) != nil || len(before.Items) != 1 {
		t.Fatal("could not read the shared cart after the concurrent writes")
	}
	blockCartQuantityUpdate(t, pool)
	var rejection map[string]any
	run("update-failed", &rejection)
	failed := app.call(500, "PUT", route+"/items/"+before.Items[0].ID, goToken, `{"quantity":6}`)
	match(failed.Body.Bytes(), rejection, "rejected quantity update")
	var after cart.Cart
	if json.Unmarshal(app.call(200, "GET", route, goToken, "").Body.Bytes(), &after) != nil || !reflect.DeepEqual(before, after) {
		t.Fatal("a rejected Go or TypeScript update changed the stored cart")
	}
}

func verifySharedCartLock(t *testing.T, pool database.Pool, store database.TransactionalDataStore, quote cart.PriceResolver,
	owner, productID string, callPublished func(context.Context, string) ([]byte, error)) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	resolving := make(chan struct{})
	released := make(chan struct{})
	release := sync.OnceFunc(func() { close(released) })
	defer release()
	service, err := cart.New(store, func(ctx context.Context, tx database.DataStore, id string, variant *string) (cart.Quote, error) {
		close(resolving)
		select {
		case <-released:
			return quote(ctx, tx, id, variant)
		case <-ctx.Done():
			return cart.Quote{}, ctx.Err()
		}
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		quantity := int64(1)
		_, err := service.Add(ctx, owner, cart.AddInput{ProductID: productID, Quantity: &quantity})
		done <- err
	}()
	select {
	case <-resolving:
	case <-ctx.Done():
		t.Fatal("Go did not enter the price resolver with the owner transaction established")
	}
	type wireResult struct {
		body []byte
		err  error
	}
	published := make(chan wireResult, 1)
	go func() {
		body, err := callPublished(ctx, "race")
		published <- wireResult{body, err}
	}()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	var waiting bool
	for !waiting {
		select {
		case <-ctx.Done():
			t.Fatal("TypeScript never waited for Go's PostgreSQL cart advisory lock")
		case <-tick.C:
			rows, err := pool.Query(ctx, `SELECT pid FROM pg_stat_activity
				WHERE datname = current_database() AND application_name = 'go-cart-typescript' AND wait_event = 'advisory'`)
			if err != nil {
				t.Fatal("could not inspect the isolated PostgreSQL lock")
			}
			waiting = len(rows.Values) == 1
		}
	}
	release()
	if err := <-done; err != nil {
		t.Fatal("Go could not commit the locked fixture cart mutation")
	}
	result := <-published
	var final cart.Cart
	if result.err != nil || json.Unmarshal(result.body, &final) != nil || len(final.Items) != 1 ||
		final.Items[0].Quantity != 2 || final.Subtotal != 39.98 {
		t.Fatal("concurrent Go and TypeScript writes lost an item or created duplicate lines")
	}
}

const publishedCartProbe = `
import assert from 'node:assert/strict'
import express from 'express'
import { bond, unbond } from '@molecule/api-bond'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { requestHandlerMap, routes } from '@molecule/api-resource-cart'
const [action, owner, buyer, productId, itemId, name] = process.argv.slice(1)
const connection = new URL(process.env.GO_REFERENCE_DATABASE_URL)
connection.searchParams.set('application_name', 'go-cart-typescript')
const db = createPool({ connectionString: connection.href })
setPool(db)
setStore(createStore(db))
const limit = 2
const uses = new Map()
bond('rate-limit', { async consume(key) {
  assert.ok([owner,buyer].some(id => key === 'resource:cart:coupon:actor:' + id))
  const used = (uses.get(key) ?? 0) + 1
  uses.set(key, used)
  return { allowed: used <= limit, total: limit, remaining: Math.max(0, limit - used),
    resetAt: new Date('2040-01-01T00:00:20.000Z'), retryAfter: 20 }
} })
const api = express()
api.use(express.json())
api.use((req, res, next) => {
  if ([owner, buyer].includes(req.headers['x-go-fixture-user'])) res.locals.session = { userId: req.headers['x-go-fixture-user'] }
  next()
})
for (const route of routes) api[route.method]('/api' + route.path, ...route.middlewares.map(name=>requestHandlerMap[name]), requestHandlerMap[route.handler])
const server = await new Promise((resolve) => {
  const listener = api.listen(0, '127.0.0.1', () => resolve(listener))
})
async function call(status, viewer, method, path, payload) {
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/cart' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(viewer ? { 'x-go-fixture-user': viewer } : {}) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  })
  assert.equal(response.status, status, method + ' ' + path)
  if (method === 'POST' && path === '/coupon') {
    assert.equal(response.headers.get('RateLimit-Limit'), String(limit))
    assert.equal(response.headers.get('RateLimit-Remaining'), String(Math.max(0, limit - uses.get('resource:cart:coupon:actor:' + viewer))))
    assert.equal(response.headers.get('RateLimit-Reset'), String(Date.parse('2040-01-01T00:00:20Z') / 1000))
    if (status === 429) assert.equal(response.headers.get('Retry-After'), '20')
  }
  return status === 204 ? undefined : response.json()
}
try {
  if (action === 'exchange') {
    const initial = await call(200, owner, 'GET', '')
    assert.equal(initial.items[0].id, itemId)
    assert.deepEqual(initial.items[0].metadata, { note: 'go–fixture' })
    assert.equal((await call(401, '', 'GET', '')).errorKey, 'resource.error.unauthorized')
    await call(200, buyer, 'GET', '')
    assert.equal((await call(404, buyer, 'DELETE', '/items/' + itemId)).errorKey, 'cart.error.itemNotFound')
    assert.equal((await call(400, owner, 'PUT', '/items/' + itemId, { quantity: 0 })).errorKey, 'cart.error.invalidQuantity')
    const rejected=[];
    for (const hint of [{price:-1},{price:'19.99'},{name:''},{image:123},{metadata:[]},{variantId:123},{quantity:null},{productId:null}]) {
      rejected.push(await call(400,owner,'POST','/items',{productId,name,price:19.99,quantity:1,...hint}));
    }
    const same = await call(201, owner, 'POST', '/items', { productId, name, price: 19.99, quantity: 1 })
    assert.equal(same.items[0].id, itemId)
    assert.equal(same.items[0].quantity, 3)
    await call(200, owner, 'PUT', '/items/' + itemId, { quantity: 5 })
    assert.equal((await call(404, owner, 'POST', '/coupon', { code: 'go-missing' })).errorKey, 'cart.error.couponNotFound')
    const discount = await call(200, owner, 'POST', '/coupon', { code: 'go-shared-twenty', value: 99 })
    assert.equal(discount.discount, 19.99)
    assert.equal((await call(429, owner, 'POST', '/coupon', { code: 'go-missing' })).errorKey, 'rateLimit.error.tooManyRequests')
    assert.equal((await call(404, buyer, 'POST', '/coupon', { code: 'go-missing' })).errorKey, 'cart.error.couponNotFound')
    const summary = await call(200, owner, 'GET', '/summary')
    const created = await call(201, buyer, 'POST', '/items', { productId, name, price: 19.99, quantity: 2,
      metadata: { source: 'go-typescript' } })
    process.stdout.write(JSON.stringify({ initial, discount, summary, created, rejected }))
  } else if (action === 'legacy') {
    const legacy = await call(200, owner, 'GET', '')
    assert.deepEqual(legacy.coupon, { code: 'go-shared-legacy', type: 'percentage', value: '20.00' })
    assert.equal(legacy.discount, 19.99)
    process.stdout.write(JSON.stringify(legacy))
  } else if (action === 'race') {
    const value = await call(201, owner, 'POST', '/items', { productId, name, price: 19.99, quantity: 1 })
    process.stdout.write(JSON.stringify(value))
  } else if (action === 'update-failed') {
    const cart = await call(200, owner, 'GET', '')
    const error = await call(500, owner, 'PUT', '/items/' + cart.items[0].id, { quantity: 6 })
    assert.deepEqual(error, { error: 'Failed to update cart item', errorKey: 'cart.error.updateFailed' })
    process.stdout.write(JSON.stringify(error))
  } else {
    for (const viewer of [owner, buyer]) {
      const empty = await call(200, viewer, 'GET', '')
      assert.deepEqual(empty.items, [])
      assert.equal(empty.total, 0)
      assert.equal(empty.coupon, undefined)
    }
    process.stdout.write('true')
  }
} finally {
  unbond('rate-limit')
  await new Promise((resolve) => server.close(resolve))
  await db.end()
}
`
