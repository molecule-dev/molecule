package app

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/resources/product"
)

func TestSQLiteProductsHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-products.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	productsHTTP(t, pool)
}

func TestPostgreSQLProductsHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	productsHTTP(t, pool)
}

func productsHTTP(t *testing.T, pool database.Pool) {
	const entries = "/api/products"
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceProduct}})
	admin, id := f.signup("go-product-admin")
	outsider, _ := f.signup("go-product-outsider")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-product-catalog-managers",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "product"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+id, role.Name, "") != nil {
		t.Fatal("catalog management policy could not be assigned")
	}
	item := func(body []byte) product.Product {
		t.Helper()
		var result product.Product
		if err := json.Unmarshal(body, &result); err != nil || !isID(result.ID) || result.CreatedAt == "" {
			t.Fatal("product did not return its catalog fields")
		}
		return result
	}
	variant := func(body []byte) product.Variant {
		t.Helper()
		var result product.Variant
		if err := json.Unmarshal(body, &result); err != nil || !isID(result.ID) || result.CreatedAt == "" {
			t.Fatal("variant did not return its required fields")
		}
		return result
	}
	request := `{"name":" Go café ","price":5125,"description":"Go catalog item","inventory":3}`
	f.call(401, "POST", entries, "", request)
	f.call(403, "POST", entries, outsider, request)
	f.call(400, "POST", entries, admin, `{"name":"Go missing price"}`)
	f.call(400, "POST", entries, admin, `{"name":"Go negative price","price":-1}`)
	f.call(400, "POST", entries, admin, `{"name":"😀","price":5}`)
	first := item(f.call(201, "POST", entries, admin, request).Body.Bytes())
	second := item(f.call(201, "POST", entries, admin, `{"name":"Go cafe","price":0,"status":"active","currency":"EUR"}`).Body.Bytes())
	if first.Name != "Go café" || first.Slug != "go-cafe" || first.Price != 5125 || first.Currency != "USD" || first.Status != product.Draft ||
		first.Inventory == nil || *first.Inventory != 3 || second.Slug != "go-cafe-2" || second.Price != 0 || second.Inventory != nil {
		t.Fatal("catalog creation lost minor units, defaults, or collision-free slugs")
	}
	var public product.Page
	if err := json.Unmarshal(f.call(200, "GET", entries+"?status=active&page=1&perPage=1", "", "").Body.Bytes(), &public); err != nil ||
		len(public.Data) != 1 || public.Data[0].ID != second.ID || public.Page != 1 || public.PerPage != 1 {
		t.Fatal("public catalog did not filter and paginate product results")
	}
	path := entries + "/" + first.ID
	f.call(403, "PATCH", path, outsider, `{"price":0}`)
	f.call(403, "PATCH", path, outsider, `{"isAdmin":true,"permissions":["product:manage"],"price":0}`)
	tokens, err := jwt.GetProvider(f.runtime.Registry())
	if err != nil {
		t.Fatal(err)
	}
	actor, err := tokens.Verify(outsider, time.Now())
	if err != nil {
		t.Fatal("could not verify the signed fixture session")
	}
	signed := func(claims jwt.AuthorizationClaims) string {
		t.Helper()
		actor.Authorization = &claims
		value, err := tokens.Sign(actor)
		if err != nil {
			t.Fatal("could not sign a fixture session with known authorization")
		}
		return value
	}
	f.call(403, "PATCH", path, signed(jwt.AuthorizationClaims{Permissions: []string{"other:manage"}}), `{"price":0}`)
	for _, claims := range []jwt.AuthorizationClaims{
		{IsAdmin: true}, {Role: "admin"}, {Roles: []string{"member", "admin"}},
		{Permissions: []string{"admin"}}, {Permissions: []string{product.AdminPermission}},
	} {
		response := item(f.call(200, "PATCH", path, signed(claims), `{"description":"Go verified catalog admin"}`).Body.Bytes())
		if response.Description == nil || *response.Description != "Go verified catalog admin" || response.Price != first.Price {
			t.Fatal("a verified catalog administrator could not update the authorized fields")
		}
	}
	f.call(403, "DELETE", path, outsider, "")
	f.call(403, "POST", path+"/variants", outsider, `{"name":"Go unsafe","price":0}`)
	f.call(400, "PATCH", path, admin, `{"price":9007199254740992}`)
	f.call(400, "PATCH", path, admin, `{"inventory":-1}`)
	changed := item(f.call(200, "PATCH", path, admin, `{"name":"Go updated","price":5250,"currency":"EUR","inventory":0,"description":null,"status":"active"}`).Body.Bytes())
	if changed.Slug != first.Slug || changed.Name != "Go updated" || changed.Price != 5250 || changed.Currency != "EUR" ||
		changed.Inventory == nil || *changed.Inventory != 0 || changed.Description != nil || changed.Status != product.Active {
		t.Fatal("product patch altered its stable slug or lost zero stock and null fields")
	}
	f.call(400, "POST", path+"/variants", admin, `{"price":100}`)
	firstVariant := variant(f.call(201, "POST", path+"/variants", admin, `{"name":" Go small ","sku":"go-small","price":0,"inventory":0}`).Body.Bytes())
	inherit := variant(f.call(201, "POST", path+"/variants", admin, `{"name":"Go inherit"}`).Body.Bytes())
	if firstVariant.ProductID != first.ID || firstVariant.Name != "Go small" || firstVariant.Price == nil || *firstVariant.Price != 0 ||
		firstVariant.Inventory == nil || *firstVariant.Inventory != 0 || inherit.Price != nil || inherit.Inventory != nil {
		t.Fatal("variant wire values confused an explicit zero with inherited values")
	}
	var visible []product.Variant
	if err := json.Unmarshal(f.call(200, "GET", path+"/variants", "", "").Body.Bytes(), &visible); err != nil ||
		len(visible) != 2 || visible[0].ID != firstVariant.ID || visible[1].ID != inherit.ID {
		t.Fatal("public variant list changed its product scope or ordering")
	}

	store := pool.(database.Stores).DataStore().(database.TransactionalDataStore)
	catalog := product.New(store, access, nil)
	editor, err := catalog.Editor(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	const workers = 6
	results := make(chan string, workers)
	for range workers {
		wg.Go(func() {
			name, price := "Go parallel product", int64(55)
			if result, err := editor.Create(t.Context(), product.Input{
				Name:  resourcewire.Optional[*string]{Set: true, Value: &name},
				Price: resourcewire.Optional[*int64]{Set: true, Value: &price},
			}); err != nil {
				t.Error("concurrent product creation failed")
			} else {
				results <- result.Slug
			}
		})
	}
	wg.Wait()
	close(results)
	seen := map[string]bool{}
	for name := range results {
		if !strings.HasPrefix(name, "go-parallel-product") || seen[name] {
			t.Fatal("concurrent product created a duplicate or invalid slug")
		}
		seen[name] = true
	}
	if len(seen) != workers {
		t.Fatal("catalog omitted product results")
	}
	f.call(204, "DELETE", path, admin, "")
	f.call(404, "GET", path, "", "")
	f.call(404, "GET", path+"/variants", "", "")
	f.call(404, "POST", path+"/variants", admin, `{"name":"Go deleted variant"}`)
	if removed, err := store.FindByID(t.Context(), "products", first.ID); err != nil || removed["deletedAt"] == nil {
		t.Fatal("product deletion did not preserve the audit row")
	}
}
