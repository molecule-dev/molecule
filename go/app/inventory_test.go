package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/inventory"
)

func TestSQLiteInventoryHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-inventory.sqlite"))
	if err != nil {
		t.Fatal("could not open SQLite inventory fixture")
	}
	inventoryHTTP(t, pool)
}

func TestPostgreSQLInventoryHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not open PostgreSQL inventory fixture")
	}
	t.Cleanup(func() { _ = pool.Close() })
	inventoryHTTP(t, pool)
}

func inventoryHTTP(t *testing.T, pool database.Pool) {
	const api = "/api/inventory"
	const base = api + "/go-coffee"
	const reservations = api + "/reservations/"
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceInventory}})
	admin, adminID := f.signup("go-inventory-admin")
	owner, ownerID := f.signup("go-inventory-owner")
	other, otherID := f.signup("go-inventory-other")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-stock-managers",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "inventory"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+adminID, role.Name, "") != nil {
		t.Fatal("inventory administrator grant could not be installed")
	}

	read := func(path, token string) inventory.Stock {
		t.Helper()
		var stock inventory.Stock
		if err := json.Unmarshal(f.call(200, "GET", path, token, "").Body.Bytes(), &stock); err != nil {
			t.Fatal("stock came back in an unexpected format")
		}
		return stock
	}
	requireStock := func(total, reserved int64) {
		t.Helper()
		stock := read(base, owner)
		if stock.VariantID != nil || stock.Total != total || stock.Reserved != reserved || stock.Available != total-reserved {
			t.Fatal("base stock balance is incorrect")
		}
	}
	assertKey := func(body, key string) {
		t.Helper()
		var wire struct {
			ErrorKey string `json:"errorKey"`
		}
		if json.Unmarshal([]byte(body), &wire) != nil || wire.ErrorKey != key {
			t.Errorf("expected error key %s", key)
		}
	}
	f.call(401, "GET", base, "", "")
	f.call(401, "GET", api+"/alerts", "", "")
	f.call(401, "GET", base+"/movements", "", "")
	f.call(404, "GET", base, owner, "")
	assertKey(f.call(403, "PUT", base, owner, `{"type":"set","quantity":12}`).Body.String(), "inventory.error.forbidden")
	f.call(403, "POST", api+"/bulk", other, `{"adjustments":[]}`)
	f.call(400, "PUT", base, admin, `{"type":"set","quantity":2.5}`)
	f.call(200, "PUT", base, admin, `{"type":"set","quantity":12.0,"variantId":"","reason":"go-stocktake"}`)
	f.call(200, "PUT", base, admin, `{"type":"add","quantity":3,"variantId":"go-large"}`)
	requireStock(12, 0)
	if item := read(base+"?variantId=go-large", owner); item.VariantID == nil || *item.VariantID != "go-large" || item.Total != 3 || !item.IsLowStock {
		t.Fatal("variant inventory was conflated with base inventory")
	}
	if body := f.call(200, "GET", api+"/alerts?threshold=4", owner, "").Body.String(); !strings.Contains(body, `"variantId":"go-large"`) || !strings.Contains(body, `"threshold":10`) {
		t.Fatal("alert filtering or stored threshold differs from the original response")
	}
	for _, fixture := range []struct {
		threshold string
		count     int
	}{{"0x4", 1}, {"Infinity", 2}, {"4&threshold=12", 0}} {
		var alerts []inventory.Alert
		body := f.call(200, "GET", api+"/alerts?threshold="+fixture.threshold, owner, "").Body.Bytes()
		if json.Unmarshal(body, &alerts) != nil || len(alerts) != fixture.count {
			t.Fatalf("inventory threshold %s lost the public numeric coercion", fixture.threshold)
		}
	}
	var movementPage inventory.MovementPage
	page := f.call(200, "GET", base+"/movements?page=0x2&limit=0x1", owner, "").Body.Bytes()
	if json.Unmarshal(page, &movementPage) != nil || movementPage.Page != 2 || movementPage.Limit != 1 || movementPage.Total != 2 || len(movementPage.Data) != 1 {
		t.Fatal("inventory movement pagination did not retain its numeric options")
	}

	f.call(400, "POST", base+"/reserve", owner, `{"quantity":1}`)
	f.call(400, "POST", base+"/reserve", owner, `{"orderId":"go-order","quantity":0}`)
	assertKey(f.call(400, "POST", base+"/reserve", owner, `{"orderId":"go-order","quantity":1.5}`).Body.String(), "inventory.error.invalidQuantity")
	assertKey(f.call(409, "POST", base+"/reserve", owner, `{"orderId":"go-order","quantity":13}`).Body.String(), "inventory.error.insufficientAvailable")
	var reservation inventory.Reservation
	body := fmt.Sprintf(`{"orderId":"go-order","quantity":4e0,"userId":%q}`, otherID)
	if err := json.Unmarshal(f.call(201, "POST", base+"/reserve", owner, body).Body.Bytes(), &reservation); err != nil ||
		!isID(reservation.ID) || reservation.UserID == nil || *reservation.UserID != ownerID || reservation.CreatedAt == "" {
		t.Fatal("reserve did not bind the recorded owner to the authenticated session")
	}
	requireStock(12, 4)
	assertKey(f.call(409, "PUT", base, admin, `{"type":"set","quantity":3}`).Body.String(), "inventory.error.insufficientStockSet")
	assertKey(f.call(409, "PUT", base, admin, `{"type":"remove","quantity":9}`).Body.String(), "inventory.error.insufficientStock")
	f.call(403, "DELETE", reservations+reservation.ID, other, "")
	f.call(403, "POST", reservations+reservation.ID+"/confirm", other, "")
	f.call(204, "POST", reservations+reservation.ID+"/confirm", owner, "")
	f.call(404, "POST", reservations+reservation.ID+"/confirm", owner, "")
	requireStock(8, 0)

	var bulk inventory.BulkResult
	body = `{"adjustments":[{"productId":"go-coffee","type":"add","quantity":5e0},{"productId":"go-coffee","type":"remove","quantity":14},{"type":"set","quantity":1}]}`
	if err := json.Unmarshal(f.call(200, "POST", api+"/bulk", admin, body).Body.Bytes(), &bulk); err != nil ||
		bulk.Total != 3 || bulk.Succeeded != 1 || bulk.Failed != 2 || len(bulk.Results) != 3 ||
		bulk.Results[1].Error != "Would drop below reserved quantity" || bulk.Results[2].ProductID != "unknown" {
		t.Fatal("bulk operation did not isolate failures or preserve result details")
	}
	requireStock(13, 0)
	var ledger inventory.MovementPage
	if err := json.Unmarshal(f.call(200, "GET", base+"/movements", owner, "").Body.Bytes(), &ledger); err != nil ||
		ledger.Total != 5 || ledger.Page != 1 || ledger.Limit != 20 || len(ledger.Data) != 5 ||
		ledger.Data[1].Type != "confirmation" || ledger.Data[1].Quantity != -4 || ledger.Data[1].ReferenceID == nil ||
		*ledger.Data[1].ReferenceID != reservation.ID {
		t.Fatal("stock movement ledger did not record exactly one settlement and the successful adjustments")
	}

	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	legacyID := uuid.New()
	if _, err := store.Create(t.Context(), "inventory_reservations", database.Record{"id": legacyID, "productId": "go-coffee",
		"orderId": "go-legacy-order", "quantity": int64(1), "createdAt": time.Now().UTC()}); err != nil {
		t.Fatal("legacy fixture could not be seeded")
	}
	f.call(403, "DELETE", reservations+legacyID, owner, "")
	f.call(204, "DELETE", reservations+legacyID, admin, "")
	requireStock(13, 0)

	t.Run("verified session claims", func(t *testing.T) {
		const claimStock = api + "/go-claims-stock"
		f.call(403, "PUT", claimStock, other, `{"type":"set","quantity":12,"isAdmin":true,"roles":["admin"]}`)
		tokens, err := jwt.GetProvider(f.runtime.Registry())
		if err != nil {
			t.Fatal("inventory fixture has no session signer")
		}
		session, err := tokens.Verify(other, time.Now())
		if err != nil {
			t.Fatal("inventory fixture could not verify the test session")
		}
		var scopedAdmin string
		for _, claim := range []jwt.AuthorizationClaims{
			{IsAdmin: true}, {Role: "admin"}, {Roles: []string{"go-guest", "admin"}},
			{Permissions: []string{"admin"}}, {Permissions: []string{inventory.AdminPermission}},
		} {
			session.Authorization = &claim
			scopedAdmin, err = tokens.Sign(session)
			if err != nil {
				t.Fatal("inventory fixture could not sign an application claim")
			}
			f.call(200, "PUT", claimStock, scopedAdmin, `{"type":"set","quantity":12}`)
		}
		session.Authorization = &jwt.AuthorizationClaims{Permissions: []string{"status:manage"}}
		unrelated, err := tokens.Sign(session)
		if err != nil {
			t.Fatal("inventory fixture could not sign an unrelated scope")
		}
		f.call(403, "PUT", claimStock, unrelated, `{"type":"set","quantity":13}`)
		var claimed inventory.Reservation
		response := f.call(201, "POST", claimStock+"/reserve", owner, `{"orderId":"go-claim-order","quantity":1}`)
		if json.Unmarshal(response.Body.Bytes(), &claimed) != nil || !isID(claimed.ID) {
			t.Fatal("could not create an owner-bound reservation for the claim check")
		}
		f.call(403, "DELETE", reservations+claimed.ID, unrelated, "")
		f.call(204, "DELETE", reservations+claimed.ID, scopedAdmin, "")
	})

	t.Run("concurrent settlement", func(t *testing.T) {
		svc := inventory.New(store, access, nil)
		editor, err := svc.Editor(t.Context(), adminID)
		if err != nil {
			t.Fatal("authorized test editor was denied")
		}
		const stockID = "go-last-one"
		var wg sync.WaitGroup
		var adjusted atomic.Int32
		quantity := int64(1)
		const workers = 8
		for range workers {
			wg.Go(func() {
				if _, err := editor.Adjust(t.Context(), inventory.Adjustment{ProductID: stockID, Type: "add", Quantity: &quantity}); err == nil {
					adjusted.Add(1)
				} else {
					t.Error("concurrent first-write adjustment failed")
				}
			})
		}
		wg.Wait()
		if got, err := svc.Stock(t.Context(), stockID, nil); err != nil || got.Total != workers || adjusted.Load() != workers {
			t.Fatal("concurrent writes lost updates or duplicated the stock record")
		}
		if _, err := editor.Adjust(t.Context(), inventory.Adjustment{ProductID: stockID, Type: "set", Quantity: &quantity}); err != nil {
			t.Fatal("could not reset stock for concurrent reservation")
		}
		won := make(chan string, workers)
		for n := range workers {
			wg.Go(func() {
				result, err := svc.Reserve(t.Context(), ownerID, stockID, nil, fmt.Sprintf("go-concurrent-%d", n), 1)
				if err == nil {
					won <- result.ID
				} else if !errors.Is(err, inventory.ErrInsufficient) {
					t.Error("concurrent reservation failed for a reason other than stock")
				}
			})
		}
		wg.Wait()
		if len(won) != 1 {
			t.Fatal("inventory oversold the last unit")
		}
		id := <-won
		var settled atomic.Int32
		for range workers {
			wg.Go(func() {
				if err := svc.Resolve(t.Context(), ownerID, id, true); err == nil {
					settled.Add(1)
				} else if !errors.Is(err, inventory.ErrReservationMissing) {
					t.Error("replayed settlement failed for a reason other than reservation state")
				}
			})
		}
		wg.Wait()
		if final, err := svc.Stock(t.Context(), stockID, nil); err != nil || final.Total != 0 || final.Reserved != 0 || settled.Load() != 1 {
			t.Fatal("parallel confirmation debited stock incorrectly")
		}
	})
}
