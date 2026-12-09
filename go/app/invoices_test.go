package app

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/resources/invoice"
)

func TestSQLiteInvoiceHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-invoice.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite invoice database")
	}
	invoiceHTTP(t, pool, true)
}

func TestPostgreSQLInvoiceHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL invoice database")
	}
	invoiceHTTP(t, pool, false)
}

func invoiceHTTP(t *testing.T, pool database.Pool, compactIDs bool) {
	now := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceInvoice}, Clock: func() time.Time { return now }})
	owner, ownerID := f.signup("go-invoice-owner")
	outsider, _ := f.signup("go-invoice-outsider")
	const endpoint = "/api/invoices"
	const request = `{"client_id":"go-client","items":[{"description":"go-line","quantity":3.5,"unit_price":10.11}],"due_date":"2027-01-03","tax_rate":10,"user_id":"untrusted","amount_paid":9000}`
	f.call(401, "POST", endpoint, "", request)
	if failure := f.call(400, "POST", endpoint, "", `{}`); !strings.Contains(failure.Body.String(), `"errors"`) {
		t.Fatal("anonymous invalid bodies must use the resource's validation envelope")
	}
	f.call(400, "POST", endpoint, owner, `{"client_id":"go-client","items":[{"description":"go-line","quantity":1}]}`)
	if failure := f.call(400, "POST", endpoint, owner, `{"client_id":"go-client","items":[{"description":"go-line","quantity":1,"unit_price":0}],"due_date":"2027-02-30"}`); !strings.Contains(failure.Body.String(), `"errorKey":"invoice.invalidDueDate"`) {
		t.Fatal("the invalid due date did not use its public error key")
	}
	if failure := f.call(400, "POST", endpoint, owner, `{"client_id":"go-client","items":[{"description":"go-line","quantity":1,"unit_price":9999999999.99}],"tax_rate":1}`); !strings.Contains(failure.Body.String(), `"errorKey":"invoice.invalidAmount"`) {
		t.Fatal("the overflow did not use its public error key")
	}
	var value invoice.Invoice
	read := func(wire []byte) invoice.Invoice {
		t.Helper()
		value = invoice.Invoice{}
		if err := json.Unmarshal(wire, &value); err != nil {
			t.Fatal("invoice did not preserve its JSON schema")
		}
		return value
	}
	created := read(f.call(201, "POST", endpoint, owner, request).Body.Bytes())
	if created.UserID != ownerID || created.Status != invoice.Draft || created.ID == "" || created.Number != "INV-2026-0001" ||
		created.Subtotal != 35.39 || created.TaxAmount != 3.54 || created.Total != 38.93 || created.AmountPaid != 0 ||
		created.IssueDate != "2026-12-07" || created.DueDate == nil || *created.DueDate != "2027-01-03" || created.Currency != "USD" {
		t.Fatalf("unexpected invoice totals, date shape or defaults: %+v", created)
	}
	path := endpoint + "/" + created.ID
	if reply := f.call(404, "GET", path, outsider, ""); reply.Body.String() != `{"error":"Invoice not found"}` {
		t.Fatal("missing invoice envelope does not match the public router")
	}
	f.call(404, "PUT", path, outsider, `{"status":"paid"}`)
	f.call(404, "POST", path+"/payment", outsider, `{"amount":5}`)
	f.call(404, "DELETE", path, outsider, "")
	f.call(400, "POST", path+"/payment", owner, `{"amount":0}`)
	partial := read(f.call(200, "POST", path+"/payment", owner, `{"amount":10}`).Body.Bytes())
	if partial.AmountPaid != 10 || partial.Status != invoice.Partial || partial.PaidAt != nil {
		t.Fatal("partial payment did not leave the correct outstanding balance and status")
	}
	service, ok := bond.Get[*invoice.Service](f.runtime.Registry(), invoice.Category)
	if !ok {
		t.Fatal("invoice service was not registered")
	}
	errs := make(chan error, 4)
	for _, amount := range []float64{3, 5, 13, 7.93} {
		go func() {
			_, err := service.RecordPayment(t.Context(), ownerID, created.ID, amount)
			errs <- err
		}()
	}
	for range 4 {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent payment failed: %v", err)
		}
	}
	paid := read(f.call(200, "GET", path, owner, "").Body.Bytes())
	if paid.Status != invoice.Paid || paid.AmountPaid != paid.Total || paid.PaidAt == nil || *paid.PaidAt != "2026-12-07T18:00:00.000Z" {
		t.Fatal("concurrent account updates lost a payment or failed to set its paid timestamp")
	}
	now = now.Add(time.Second)
	updated := read(f.call(200, "PUT", path, owner, `{}`).Body.Bytes())
	if updated.UpdatedAt != "2026-12-07T18:00:01.000Z" || updated.AmountPaid != paid.AmountPaid || updated.PaidAt == nil || *updated.PaidAt != *paid.PaidAt {
		t.Fatal("empty updates must advance only the update timestamp")
	}
	var page invoice.Page
	filter := "?client_id=go-client&status=paid&page=1&limit=1"
	if json.Unmarshal(f.call(200, "GET", endpoint+filter, owner, "").Body.Bytes(), &page) != nil ||
		page.Total != 1 || len(page.Data) != 1 || page.Data[0].ID != created.ID || page.Page != 1 || page.Limit != 1 {
		t.Fatal("list filters did not preserve the invoice pagination contract")
	}
	if json.Unmarshal(f.call(200, "GET", endpoint+filter, outsider, "").Body.Bytes(), &page) != nil || page.Total != 0 || len(page.Data) != 0 {
		t.Fatal("invoice listing leaked another owner's records")
	}
	if json.Unmarshal(f.call(200, "GET", endpoint+"?page=1&limit=1200", owner, "").Body.Bytes(), &page) != nil || page.Limit != 1200 || len(page.Data) != 1 {
		t.Fatal("large valid page sizes must remain visible in the response")
	}
	if json.Unmarshal(f.call(200, "GET", endpoint+"?page=9e12&limit=9e12", owner, "").Body.Bytes(), &page) != nil ||
		page.Page != 2147483647 || page.Limit != 2147483647 || page.Total != 1 || len(page.Data) != 0 {
		t.Fatal("large pagination offsets must preserve the bounded page and limit without a server error")
	}
	f.call(204, "DELETE", path, owner, "")
	f.call(404, "GET", path, owner, "")
	second := read(f.call(201, "POST", endpoint, owner, request).Body.Bytes())
	if second.ID == created.ID || second.Number != created.Number {
		t.Fatal("numbering after deletion must start from the current owner count")
	}
	changed := read(f.call(200, "PUT", endpoint+"/"+second.ID, owner, `{"status":"paid","tax_rate":20}`).Body.Bytes())
	if changed.Total != 42.47 || changed.TaxAmount != 7.08 || changed.AmountPaid != changed.Total || changed.PaidAt == nil {
		t.Fatal("settlement and recalculation in a single update used different totals")
	}
	results := make(chan invoice.Invoice, 2)
	for range 2 {
		go func() {
			value, err := service.Create(t.Context(), ownerID, invoice.CreateInput{ClientID: "go-client", Items: []invoice.LineItem{{Description: "go-line", Quantity: 1, UnitPrice: 1}}})
			errs <- err
			results <- value
		}()
	}
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent invoice issue failed: %v", err)
		}
	}
	firstNumber, secondNumber := (<-results).Number, (<-results).Number
	if firstNumber == secondNumber || firstNumber == second.Number || secondNumber == second.Number {
		t.Fatal("concurrent invoice issue reused a number")
	}

	decimal := read(f.call(201, "POST", endpoint, owner,
		`{"client_id":"go-decimal","items":[{"description":"go-half-cent","quantity":1,"unit_price":1.005}],"tax_rate":0.5,"due_date":"2027-03-21T09:30:00+02:00"}`).Body.Bytes())
	if decimal.Subtotal != 1.01 || decimal.TaxAmount != 0.01 || decimal.Total != 1.02 ||
		decimal.DueDate == nil || *decimal.DueDate != "2027-03-21" {
		t.Fatal("invoice lost an exact half-cent during subtotal or tax rounding")
	}
	decimalPath := endpoint + "/" + decimal.ID
	decimal = read(f.call(200, "PUT", decimalPath, owner, `{"due_date":"2027-03-22T23:00:00-04:00"}`).Body.Bytes())
	if decimal.DueDate == nil || *decimal.DueDate != "2027-03-22" {
		t.Fatal("invoice update did not retain the written calendar day")
	}
	decimal = read(f.call(200, "POST", decimalPath+"/payment", owner, `{"amount":1.005}`).Body.Bytes())
	if decimal.AmountPaid != 1.01 || decimal.Status != invoice.Partial || decimal.PaidAt != nil {
		t.Fatal("half-cent payment lost precision or changed settlement state prematurely")
	}
	decimal = read(f.call(200, "POST", decimalPath+"/payment", owner, `{"amount":0.01}`).Body.Bytes())
	if decimal.AmountPaid != 1.02 || decimal.Status != invoice.Paid || decimal.PaidAt == nil {
		t.Fatal("invoice did not settle when exact payments reached its total")
	}
	if compactIDs {
		compactID := strings.ReplaceAll(decimal.ID, "-", "")
		if _, err := pool.Exec(t.Context(), `UPDATE "invoices" SET "id" = $1 WHERE "id" = $2`, compactID, decimal.ID); err != nil {
			t.Fatal("could not seed an invoice ID in the existing SQLite format")
		}
		legacyPath := endpoint + "/" + compactID
		if read(f.call(200, "GET", legacyPath, owner, "").Body.Bytes()).ID != compactID {
			t.Fatal("invoice read did not preserve the existing compact SQLite ID")
		}
		f.call(200, "PUT", legacyPath, owner, `{}`)
		f.call(204, "DELETE", legacyPath, owner, "")
	}
}
