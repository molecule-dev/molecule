package app

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/invoice"
)

func TestPublishedInvoiceWritersSharePostgreSQLLocks(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_INVOICE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the published TypeScript invoice and database bonds")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the published TypeScript invoices")
	}
	dsn := dbtest.PostgreSQLURL(t)
	pool, err := postgresql.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal("could not open the isolated invoice database")
	}
	fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceInvoice}})
	token, owner := fixture.signup("go-cross-runtime-invoice")
	otherToken, other := fixture.signup("go-cross-runtime-invoice-outsider")
	service, ok := bond.Get[*invoice.Service](fixture.runtime.Registry(), invoice.Category)
	if !ok {
		t.Fatal("the native app did not expose its invoice service")
	}
	const root = "/api/invoices"
	var first invoice.Invoice
	response := fixture.call(201, "POST", root, token,
		`{"client_id":"go-cross-runtime","items":[{"description":"go-original","quantity":1,"unit_price":0.8}]}`)
	if json.Unmarshal(response.Body.Bytes(), &first) != nil || first.ID == "" {
		t.Fatal("native fixture did not create its initial invoice")
	}
	const writers = 8
	const program = `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
	const [dir, owner, other, initial, writers] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(dir,'node_modules','@molecule',name,'dist','index.js')));
const {default:express} = await import(pathToFileURL(join(dir,'node_modules','express','index.js')));
const {setPool,setStore} = await load('api-database');
const {createPool,createStore} = await load('api-database-postgresql');
const {
  createInvoiceForUser, createInvoiceRouter, deleteInvoiceForUser, getInvoiceForUser, listInvoicesForUser,
  recordPayment, updateInvoiceForUser,
} = await load('api-resource-invoice');
const app = express();
app.use(express.json(),(req,res,next)=>{
  const userId = req.get('X-Go-Fixture-User');
  if (userId) res.locals.session={userId};
  next();
});
app.use('/invoices',createInvoiceRouter());
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
const server = app.listen(0,'127.0.0.1');
await once(server,'listening');
const base = 'http://127.0.0.1:'+server.address().port+'/invoices';
const call = async(method,path,user,body,status)=>{
  const headers={'Content-Type':'application/json'};
  if (user) headers['X-Go-Fixture-User']=user;
  const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
  assert.equal(response.status,status);
  if (status===204) {
    assert.equal(await response.text(),'');
    return undefined;
  }
  return response.json();
};
try {
  for (const [body, status, keys] of [
    [{},400,['error','errors']],
    [{client_id:'go-anonymous',items:[{description:'go-line',quantity:1,unit_price:1}]},401,['error']],
  ]) {
    assert.deepEqual(Object.keys(await call('POST','',null,body,status)).sort(),keys);
  }
  const initialPath='/'+initial;
  assert.equal((await call('GET',initialPath,owner,undefined,200)).total,0.8);
  const forbidden=await call('GET',initialPath,other,undefined,404);
  const input={client_id:'go-reference-http',items:[{description:'go-http-line',quantity:2,unit_price:1.25}]};
  const inserted=await call('POST','',owner,input,201);
  assert.equal(inserted.user_id,owner);
  assert.equal(inserted.total,2.5);
  const path='/'+inserted.id;
  const changed=await call('PUT',path,owner,{status:'sent',notes:'go-http-update'},200);
  assert.equal(changed.status,'sent');
  assert.equal(changed.notes,'go-http-update');
  const paid=await call('POST',path+'/payment',owner,{amount:1.25},200);
  assert.equal(paid.amount_paid,1.25);
  assert.equal(paid.status,'partial');
  const paidOff=await call('POST',path+'/payment',owner,{amount:1.25},200);
  assert.equal(paidOff.amount_paid,2.5);
  assert.equal(paidOff.status,'paid');
  assert.ok(paidOff.paid_at);
  const listed=await call('GET','?client_id=go-reference-http&limit=0x20',owner,undefined,200);
  assert.equal(listed.limit,32);
  assert.deepEqual(listed.data.map(row=>row.id),[inserted.id]);
  await call('DELETE',path,other,undefined,404);
  await call('DELETE',path,owner,undefined,204);
  await call('GET',path,owner,undefined,404);
  const current = await getInvoiceForUser(initial,owner);
  assert.equal(current.total,0.8);
  const past = '2026-01-01T00:00:00.000Z';
  await pool.query('UPDATE "invoices" SET "updated_at" = $1 WHERE "id" = $2', [past, initial]);
  const touched = await updateInvoiceForUser(initial,owner,{});
  assert.ok(touched.updated_at > past);
  assert.equal(touched.total,current.total);
  const wide = await listInvoicesForUser(owner,{page:1,limit:1200});
  assert.equal(wide.limit,1200);
  assert.deepEqual(wide.data.map(row=>row.id),[initial]);
	const reuse = {client_id:'go-reference-delete',items:[{description:'go-delete',quantity:1,unit_price:1}]};
	const deleted = await createInvoiceForUser(owner,reuse);
  assert.ok(await deleteInvoiceForUser(deleted.id,owner));
	const reissued = await createInvoiceForUser(owner,reuse);
  assert.equal(reissued.number,deleted.number);
  assert.notEqual(reissued.id,deleted.id);
  assert.ok(await deleteInvoiceForUser(reissued.id,owner));
	process.stdout.write(JSON.stringify({forbidden,deletedId:inserted.id})+'\n');
  const ready = once(process.stdin,'end');
  process.stdin.resume();
  await ready;
  await Promise.all(Array.from({length:Number(writers)},async (_,index)=>{
    const created = await createInvoiceForUser(owner,{client_id:'go-reference-writer',
      items:[{description:'go-node-item-'+index,quantity:1,unit_price:1.005}]});
    assert.equal(created.total,1.01);
    const paid = await recordPayment(initial,owner,0.05);
    assert.ok(paid.amount_paid>0);
  }));
  process.stdout.write('go-done');
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference, owner, other, first.ID, strconv.Itoa(writers))
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC", "GO_REFERENCE_DATABASE_URL=" + dsn}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = command.Start(); err != nil {
		t.Fatal("could not start the pinned TypeScript invoice process")
	}
	waited := false
	defer func() {
		if !waited {
			cancel()
			_ = command.Wait()
		}
	}()
	replies := bufio.NewReader(stdout)
	var contract struct {
		Forbidden struct{ Error string }
		DeletedID string
	}
	if started, err := replies.ReadBytes('\n'); err != nil || json.Unmarshal(started, &contract) != nil ||
		contract.Forbidden.Error == "" || !isID(contract.DeletedID) {
		t.Fatal("TypeScript did not read the invoice written by Go")
	}
	if forbidden := fixture.call(404, "GET", root+"/"+first.ID, otherToken, ""); forbidden.Body.String() !=
		`{"error":`+strconv.Quote(contract.Forbidden.Error)+`}` {
		t.Fatal("the invoice routes returned different owner-scoped errors")
	}
	fixture.call(404, "GET", root+"/"+contract.DeletedID, token, "")
	start := make(chan struct{})
	results := make(chan error, writers)
	for range writers {
		go func() {
			<-start
			_, err := service.Create(ctx, owner, invoice.CreateInput{ClientID: "go-native-writer",
				Items: []invoice.LineItem{{Description: "go-native-item", Quantity: 1, UnitPrice: 1.005}}})
			if err == nil {
				_, err = service.RecordPayment(ctx, owner, first.ID, 0.05)
			}
			results <- err
		}()
	}
	close(start)
	if err := stdin.Close(); err != nil {
		t.Fatal(err)
	}
	for range writers {
		if err := <-results; err != nil {
			t.Fatal("native invoice or payment failed during cross-runtime writes")
		}
	}
	tail, readErr := io.ReadAll(io.LimitReader(replies, 128))
	err = command.Wait()
	waited = true
	if readErr != nil || err != nil || string(tail) != "go-done" {
		t.Fatal("the published invoice service did not finish its concurrent writes")
	}
	paid, err := service.Get(ctx, owner, first.ID)
	if err != nil || paid.AmountPaid != 0.80 || paid.Status != invoice.Paid || paid.PaidAt == nil {
		t.Fatal("concurrent TypeScript and Go writes lost a payment")
	}
	page, err := service.List(ctx, owner, invoice.Query{Limit: 30})
	if err != nil || len(page.Data) != 1+2*writers {
		t.Fatal("concurrent TypeScript and Go writes lost an invoice")
	}
	numbers := make(map[string]bool, len(page.Data))
	for _, row := range page.Data {
		if numbers[row.Number] {
			t.Fatal("concurrent TypeScript and Go writes reused an invoice number")
		}
		numbers[row.Number] = true
	}
}
