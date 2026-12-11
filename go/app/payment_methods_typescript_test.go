package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/payments/stripe"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/paymentmethod"
)

func TestPublishedPaymentMethodsSharePostgreSQL(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_PAYMENT_METHOD_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript saved-method and database providers")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published saved-method provider")
	}
	for _, schema := range []string{"Go", "LegacyGo", "Published"} {
		t.Run(schema, func(t *testing.T) { verifyPublishedPaymentMethods(t, fixture, schema) })
	}
}

func verifyPublishedPaymentMethods(t *testing.T, fixture, schema string) {
	t.Helper()
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated saved-method database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	legacyID, legacyOwner := uuid.New(), uuid.New()
	legacyCreated := time.Date(2026, 1, 1, 1, 0, 0, 0, time.UTC)
	switch schema {
	case "Published":
		for _, name := range []string{"payment_methods.sql", "payment_method_customers.sql"} {
			file := filepath.Join(fixture, "node_modules", "@molecule", "api-resource-payment-method", "src", "__setup__", name)
			ddl, err := os.ReadFile(file)
			if err != nil {
				t.Fatal("could not read the published saved-method schema")
			}
			if _, err := pool.Exec(t.Context(), string(ddl)); err != nil {
				t.Fatal("could not initialize the published saved-method schema")
			}
		}
	case "LegacyGo":
		if _, err := pool.Exec(t.Context(), legacyPaymentMethodCustomersDDL); err != nil {
			t.Fatal("could not initialize the legacy saved-method customer schema")
		}
		if _, err := pool.Exec(t.Context(), `INSERT INTO "payment_method_customers" ("id", "userId", "provider", "providerCustomerId", "createdAt")
			VALUES ($1, $2, 'stripe', 'cus_go_legacy', $3)`, legacyID, legacyOwner, legacyCreated); err != nil {
			t.Fatal("could not create the legacy customer binding")
		}
	}
	upstream := &cardProviderFixture{customers: map[string]string{}, cards: map[string]string{}, detached: map[string]int{}}
	var customerPosts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/customers" {
			customerPosts.Add(1)
		}
		upstream.serve(t, w, r)
	}))
	t.Cleanup(server.Close)
	provider, err := stripe.New(stripe.Config{BaseURL: server.URL, APIKey: "go-payment-fixture-key"})
	if err != nil {
		t.Fatal("could not configure the isolated Stripe protocol fixture")
	}
	app := newResourceFixture(t, Config{Database: pool, PaymentMethods: provider, Resources: []Resource{ResourceUser, ResourcePaymentMethod}})
	if schema == "LegacyGo" {
		rows, err := pool.Query(t.Context(), `SELECT "customerId" FROM "payment_method_customers"
			WHERE "id" = $1 AND "userId" = $2 AND "createdAt" = $3`, legacyID, legacyOwner, legacyCreated)
		if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "cus_go_legacy" {
			t.Fatal("the migration did not preserve the legacy customer binding and metadata")
		}
	}
	ownerToken, owner := app.signup("go-payment-reference-owner")
	otherToken, other := app.signup("go-payment-reference-other")
	const route = "/api/me/payment-methods"
	var setup paymentmethod.Setup
	if json.Unmarshal(app.call(201, "POST", route+"/setup-intent", ownerToken, "").Body.Bytes(), &setup) != nil || setup.CustomerID == "" {
		t.Fatal("Go could not establish a shared billing customer")
	}
	upstream.mu.Lock()
	upstream.cards["pm_go_shared"] = setup.CustomerID
	upstream.mu.Unlock()
	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	service := paymentmethod.New(store, provider, nil)
	card, err := service.Attach(t.Context(), owner, "pm_go_shared")
	if err != nil || !card.IsDefault || card.ProviderCustomerID != setup.CustomerID {
		t.Fatal("Go could not create the first shared saved method")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", publishedPaymentMethodsProgram, owner, other, setup.CustomerID, card.ID)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_REFERENCE_DATABASE_URL=" + dsn}
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published saved-method provider could not exercise the shared database")
	}
	var reference struct {
		Other  paymentmethod.Setup
		New    paymentmethod.Method
		Errors []map[string]any
	}
	if json.Unmarshal(output, &reference) != nil || reference.Other.CustomerID != "cus_go_published" || !isID(reference.New.ID) || len(reference.Errors) != 3 {
		t.Fatal("the published saved-method provider returned an invalid result")
	}
	for index, body := range [][]byte{
		app.call(401, "GET", route, "", "").Body.Bytes(),
		app.call(404, "PUT", route+"/"+reference.New.ID+"/default", otherToken, "").Body.Bytes(),
		app.call(404, "DELETE", route+"/"+reference.New.ID, otherToken, "").Body.Bytes(),
	} {
		var actual map[string]any
		if json.Unmarshal(body, &actual) != nil || !reflect.DeepEqual(actual, reference.Errors[index]) {
			t.Fatalf("saved-method HTTP response %d differed from the published contract", index+1)
		}
	}
	var methods []paymentmethod.Method
	if json.Unmarshal(app.call(200, "GET", route, ownerToken, "").Body.Bytes(), &methods) != nil || !reflect.DeepEqual(methods, []paymentmethod.Method{reference.New}) {
		t.Fatal("Go did not see the shared replacement and default flag")
	}
	upstream.mu.Lock()
	upstream.customers["go-"+other] = reference.Other.CustomerID
	upstream.cards[reference.New.ProviderPaymentMethodID] = setup.CustomerID
	upstream.mu.Unlock()
	var reused paymentmethod.Setup
	if json.Unmarshal(app.call(201, "POST", route+"/setup-intent", otherToken, "").Body.Bytes(), &reused) != nil ||
		reused.CustomerID != reference.Other.CustomerID || customerPosts.Load() != 1 {
		t.Fatal("Go did not reuse the published billing customer")
	}
	app.call(204, "DELETE", route+"/"+reference.New.ID, ownerToken, "")
	upstream.mu.Lock()
	detached := upstream.detached[reference.New.ProviderPaymentMethodID]
	upstream.mu.Unlock()
	if detached != 1 {
		t.Fatal("Go did not detach the published saved method through the fixture")
	}
}

const publishedPaymentMethodsProgram = `
import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {bond,unbond} from '@molecule/api-bond';
import {setPool,setStore} from '@molecule/api-database';
import {createPool,createStore} from '@molecule/api-database-postgresql';
import {attachPaymentMethod,requestHandlerMap,routes} from '@molecule/api-resource-payment-method';

const [owner,other,customer,id] = process.argv.slice(1);
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const detaches=[];
bond('payments','stripe',{
  async createSetupIntent({customerId,metadata}) {
    if (metadata.userId===owner) assert.equal(customerId,customer);
    if (metadata.userId===other) assert.equal(customerId,undefined);
    return {id:'seti_go_published',clientSecret:'go-published-setup-fixture',customerId:customerId??'cus_go_published'};
  },
  async getPaymentMethod(method) {
    return {id:method,customerId:customer,last4:'1111',brand:'visa',expMonth:8,expYear:2040};
  },
  async detachPaymentMethod(method) {detaches.push(method);return true;},
});
const app = express();
app.use(express.json(), (req,res,next)=>{
  const userId = req.get('X-Go-Fixture-User');
  if (userId) res.locals.session={userId};
  next();
});
bond('rate-limit',{async consume(){return {allowed:true,total:50,remaining:49,resetAt:new Date()};}});
for (const route of routes) app[route.method]('/api'+route.path,...route.middlewares.map(name=>requestHandlerMap[name]),requestHandlerMap[route.handler]);
const server = app.listen(0,'127.0.0.1');
try {
  await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port+'/api/me/payment-methods';
  const call = async(method,path,user,status)=>{
    const headers={'Content-Type':'application/json'};
    if (user) headers['X-Go-Fixture-User']=user;
    const response=await fetch(base+path,{method,headers});
    assert.equal(response.status,status,method+' '+path);
    if (path==='/setup-intent' && status===201) assert.equal(response.headers.get('Cache-Control'),'no-store');
    return status===204?undefined:response.json();
  };
  assert.equal((await call('GET','',owner,200))[0].id,id);
  assert.equal((await call('POST','/setup-intent',owner,201)).customerId,customer);
  const otherSetup=await call('POST','/setup-intent',other,201);
  await assert.rejects(attachPaymentMethod(other,'pm_go_published'));
  const added=await attachPaymentMethod(owner,'pm_go_published');
  assert.equal(added.isDefault,false);
  const path='/'+added.id;
  const errors=[await call('GET','',null,401),await call('PUT',path+'/default',other,404),await call('DELETE',path,other,404)];
  const promoted=await call('PUT',path+'/default',owner,200);
  assert.equal(promoted.isDefault,true);
  assert.equal((await call('GET','',owner,200)).find(card=>card.id===id).isDefault,false);
  await call('DELETE','/'+id,owner,204);
  assert.deepEqual(detaches,['pm_go_shared']);
  unbond('payments','stripe');
  assert.deepEqual(await call('POST','/setup-intent',owner,503),{
    error:'A payment method setup provider is not configured.',errorKey:'paymentMethod.error.setupIntentFailed',
  });
  process.stdout.write(JSON.stringify({other:otherSetup,new:promoted,errors}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
