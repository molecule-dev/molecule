package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/order"
	"github.com/molecule-dev/molecule/go/resources/product"
)

func TestPublishedOrdersSharePostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_ORDER_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript order and database providers")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published order provider")
	}
	for _, schema := range []string{"Go", "Published"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedOrders(t, fixture, schema == "Published") })
	}
}

func verifyPublishedOrders(t *testing.T, fixture string, publishedSchema bool) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated order database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	if publishedSchema {
		file := filepath.Join(fixture, "node_modules", "@molecule", "api-resource-order", "src", "__setup__", "orders.sql")
		ddl, err := os.ReadFile(file)
		if err != nil {
			t.Fatal("could not read the published order schema")
		}
		if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
			t.Fatal("could not initialize the published order schema")
		}
	}
	access := custom.New(custom.Config{})
	var merchantID string
	config := Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceProduct, ResourceOrder},
		OrderLifecyclePolicy: func(_ context.Context, change order.LifecycleChange, request *http.Request) (bool, error) {
			row := change.Order
			return request != nil && request.Header.Get("X-Go-Fixture-Scope") == "go-order-merchant" &&
				change.ActorID == merchantID && change.ActorID != row.UserID && isID(row.ID) &&
				row.Total == 419300 && row.Notes != nil && *row.Notes == "go-reference-order" &&
				row.ShippingAddressJSON != nil && strings.Contains(*row.ShippingAddressJSON, "Go Fixture Lane"), nil
		}}
	app := newResourceFixture(t, config)
	buyerToken, buyer := app.signup("go-order-reference-buyer")
	outsiderToken, outsider := app.signup("go-order-reference-outsider")
	merchantToken, merchant := app.signup("go-order-reference-merchant")
	merchantID = merchant
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-order-reference-catalog",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "product"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+merchantID, role.Name, "") != nil {
		t.Fatal("could not configure the fixture catalog manager")
	}
	var coffee, tea product.Product
	if json.Unmarshal(app.call(201, "POST", "/api/products", merchantToken, `{"name":"Go Coffee","price":2199,"status":"active"}`).Body.Bytes(), &coffee) != nil ||
		json.Unmarshal(app.call(201, "POST", "/api/products", merchantToken, `{"name":"Go Tea","price":997,"status":"active"}`).Body.Bytes(), &tea) != nil || !isID(coffee.ID) || !isID(tea.ID) {
		t.Fatal("could not initialize the fixture catalog")
	}
	const route = "/api/orders"
	input := fmt.Sprintf(`{"items":[{"productId":%q,"price":0.01,"name":"Go Tea","quantity":2},
		{"productId":%q,"price":0.01,"name":"Go Coffee","quantity":1}],
		"shippingAddress":{"line1":"Go Fixture Lane","city":"Tallinn","postalCode":"10101","country":"EE"},"notes":"go-reference-order"}`, tea.ID, coffee.ID)
	var created order.Order
	if json.Unmarshal(app.call(201, "POST", route, buyerToken, input).Body.Bytes(), &created) != nil ||
		!isID(created.ID) || created.Total != 4193 || created.ShippingAddress == nil {
		t.Fatal("Go could not create the catalog-priced order")
	}
	path := route + "/" + created.ID
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedOrdersProgram, buyer, outsider, merchant, created.ID, input)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published order provider could not exercise the shared database")
	}
	var reference struct {
		Native, Foreign order.Order
		Errors          []map[string]any
		History         []order.Event
		Pages           []order.Page
	}
	if json.Unmarshal(output, &reference) != nil || !isID(reference.Foreign.ID) || len(reference.Errors) != 5 || len(reference.History) != 6 ||
		len(reference.Pages) != 4 {
		t.Fatal("the published order provider returned an invalid result")
	}
	if !reflect.DeepEqual(reference.Native, created) {
		t.Fatal("the published order provider read a different Go order")
	}
	for index, body := range [][]byte{
		app.call(401, "GET", route, "", "").Body.Bytes(),
		app.call(403, "GET", path, outsiderToken, "").Body.Bytes(),
		app.call(403, "PUT", path+"/status", buyerToken, `{"status":"confirmed"}`).Body.Bytes(),
		app.call(400, "PUT", path+"/status", buyerToken, `{"status":42}`).Body.Bytes(),
		app.call(400, "POST", route, buyerToken, `{"items":[]}`).Body.Bytes(),
	} {
		var actual map[string]any
		if json.Unmarshal(body, &actual) != nil || !reflect.DeepEqual(actual, reference.Errors[index]) {
			t.Fatalf("order HTTP error response %d differed from the published contract", index+1)
		}
	}
	var changed order.Order
	if json.Unmarshal(app.call(200, "GET", path, buyerToken, "").Body.Bytes(), &changed) != nil || changed.Status != order.Refunded ||
		changed.Total != created.Total || !reflect.DeepEqual(changed.Items, created.Items) {
		t.Fatal("Go did not see the published lifecycle changes without losing the original money and items")
	}
	var history []order.Event
	if json.Unmarshal(app.call(200, "GET", path+"/history", buyerToken, "").Body.Bytes(), &history) != nil || len(history) != len(reference.History) {
		t.Fatal("Go did not see the complete published order history")
	}
	for index, got := range history {
		want := reference.History[index]
		var gotMetadata, wantMetadata map[string]any
		_ = json.Unmarshal(got.Metadata, &gotMetadata)
		_ = json.Unmarshal(want.Metadata, &wantMetadata)
		if got.ID != want.ID || got.OrderID != want.OrderID || got.Status != want.Status || got.CreatedAt != want.CreatedAt ||
			(len(got.Metadata) == 0) != (len(want.Metadata) == 0) || !reflect.DeepEqual(gotMetadata, wantMetadata) {
			t.Fatalf("Go and the published order provider read different lifecycle event %d", index+1)
		}
	}
	foreignPath := route + "/" + reference.Foreign.ID
	var foreign order.Order
	if json.Unmarshal(app.call(200, "GET", foreignPath, buyerToken, "").Body.Bytes(), &foreign) != nil || !reflect.DeepEqual(foreign, reference.Foreign) {
		t.Fatal("Go read a different order from the published provider's persisted version")
	}
	for index, query := range []string{
		"?page=0x2&limit=0b1",
		"?page=%EF%BB%BF0o1&limit=-5&status=pending",
		"?page=2&page=1&limit=1&limit=2",
		"?page=NaN&limit=Infinity",
	} {
		var actual order.Page
		if json.Unmarshal(app.call(200, "GET", route+query, buyerToken, "").Body.Bytes(), &actual) != nil ||
			!reflect.DeepEqual(actual, reference.Pages[index]) {
			t.Fatalf("order listing query %d differed from the published provider", index+1)
		}
	}
	if json.Unmarshal(app.call(200, "POST", foreignPath+"/cancel", buyerToken, `{"reason":"go-reference-cancel"}`).Body.Bytes(), &foreign) != nil || foreign.Status != order.Cancelled {
		t.Fatal("the buyer could not cancel its pending published order through Go")
	}
	var scoped order.Order
	if json.Unmarshal(app.call(201, "POST", route, buyerToken, input).Body.Bytes(), &scoped) != nil || !isID(scoped.ID) {
		t.Fatal("could not create the scoped merchant fixture")
	}
	scopedPath := route + "/" + scoped.ID
	var denial map[string]any
	if json.Unmarshal(app.call(403, "PUT", scopedPath+"/status", merchantToken, `{"status":"confirmed"}`).Body.Bytes(), &denial) != nil ||
		!reflect.DeepEqual(denial, reference.Errors[2]) {
		t.Fatal("the request-aware policy admitted a merchant without the request scope")
	}
	request := httptest.NewRequest("PUT", scopedPath+"/status", strings.NewReader(`{"status":"confirmed"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+merchantToken)
	request.Header.Set("X-Go-Fixture-Scope", "go-order-merchant")
	reply := httptest.NewRecorder()
	app.runtime.ServeHTTP(reply, request)
	var allowed order.Order
	if reply.Code != http.StatusOK || json.Unmarshal(reply.Body.Bytes(), &allowed) != nil || allowed.Status != order.Confirmed {
		t.Fatal("the persisted row and scoped request did not authorize the merchant change")
	}
}

const publishedOrdersProgram = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {requestHandlerMap,routes,setOrderMerchantAuthorizer} from '@molecule/api-resource-order';

const [buyer,outsider,merchant,id,fixtureInput] = process.argv.slice(1);
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const app = express();
app.use(express.json(), (req,res,next)=>{
  const userId = req.get('X-Go-Fixture-User');
  if (userId) res.locals.session={userId};
  next();
});
for (const route of routes) app[route.method]('/api'+route.path,requestHandlerMap[route.handler]);
const server = app.listen(0,'127.0.0.1');
try {
  await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port+'/api/orders';
  const call = async(method,path,user,status,body,scope)=>{
    const headers={'Content-Type':'application/json'};
    if (user) headers['X-Go-Fixture-User']=user;
    if (scope) headers['X-Go-Fixture-Scope']=scope;
    const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal(response.status,status,method+' '+path);
    return response.json();
  };
  const path='/'+id;
  const native=await call('GET',path,buyer,200);
  assert.equal(native.userId,buyer);
  assert.deepEqual(native.items.map(item=>item.price),[997,2199]);
  const errors=[
    await call('GET','',null,401),
    await call('GET',path,outsider,403),
    await call('PUT',path+'/status',buyer,403,{status:'confirmed'}),
    await call('PUT',path+'/status',buyer,400,{status:42}),
    await call('POST','',buyer,400,{items:[]}),
  ];
  await call('PUT',path+'/status',merchant,403,{status:'confirmed'});
  const scope='go-order-merchant';
  setOrderMerchantAuthorizer((row,user,req)=>user===merchant&&user!==row.userId&&
    Number(row.total)===4193&&row.notes==='go-reference-order'&&
    JSON.stringify(row.shippingAddress).includes('Go Fixture Lane')&&req.headers['x-go-fixture-scope']===scope);
  await call('PUT',path+'/status',merchant,403,{status:'confirmed'});
  await call('PUT',path+'/status',merchant,409,{status:'shipped'},scope);
  for (const status of ['confirmed','processing','shipped','delivered']) {
    const changed=await call('PUT',path+'/status',merchant,200,{status,metadata:{reference:'go-reference-'+status}},scope);
    assert.equal(changed.status,status);
    assert.deepEqual(changed.items,native.items);
    assert.equal(changed.total,native.total);
  }
  const refund=await call('POST',path+'/refund',merchant,200,{amount:34.56,reason:'go-reference-refund'},scope);
  assert.equal(refund.amount,34.56);
  assert.equal(refund.status,'refunded');
  for (const [status,metadata] of [['processing','["go-legacy-event"]'],['shipped','null']]) {
    await pool.query('UPDATE "order_events" SET "metadata" = $1 WHERE "orderId" = $2 AND "status" = $3',[metadata,id,status]);
  }
  const history=await call('GET',path+'/history',buyer,200);
  assert.deepEqual(history.map(event=>event.status),['pending','confirmed','processing','shipped','delivered','refunded']);
  assert.equal(Object.hasOwn(history[2],'metadata'),false);
  assert.equal(Object.hasOwn(history[3],'metadata'),false);
  assert.equal(history[5].metadata.reason,'go-reference-refund');
  const foreign=await call('POST','',buyer,201,JSON.parse(fixtureInput));
  assert.equal(foreign.total,native.total);
  assert.deepEqual((await call('GET','?status=pending&limit=1',buyer,200)).data,[foreign]);
  assert.deepEqual((await call('GET','',outsider,200)).data,[]);
  const queries=['?page=0x2&limit=0b1','?page=%EF%BB%BF0o1&limit=-5&status=pending','?page=2&page=1&limit=1&limit=2','?page=NaN&limit=Infinity'];
  const pages=await Promise.all(queries.map(query=>call('GET',query,buyer,200)));
  process.stdout.write(JSON.stringify({native,foreign,errors,history,pages}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
