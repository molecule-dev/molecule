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
	"github.com/molecule-dev/molecule/go/core/database"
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
const [dir, owner, initial, writers] = process.argv.slice(1);
const load = name => import(pathToFileURL(join(dir,'node_modules','@molecule',name,'dist','index.js')));
const {setPool,setStore} = await load('api-database');
const {createPool,createStore} = await load('api-database-postgresql');
const {getInvoiceForUser,createInvoiceForUser,recordPayment} = await load('api-resource-invoice');
const pool = createPool({connectionString:process.env.GO_REFERENCE_DATABASE_URL});
setPool(pool);
setStore(createStore(pool));
try {
  const current = await getInvoiceForUser(initial,owner);
  assert.equal(current.total,0.8);
  process.stdout.write('go-ready\n');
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
  await pool.end();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference, owner, first.ID, strconv.Itoa(writers))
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
	if started, err := replies.ReadString('\n'); err != nil || started != "go-ready\n" {
		t.Fatal("TypeScript did not read the invoice written by Go")
	}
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
