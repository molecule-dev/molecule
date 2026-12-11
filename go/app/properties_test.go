package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/property"
)

func TestSQLitePropertyHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-properties.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite property fixture")
	}
	propertyHTTP(t, pool)
}

func TestPostgreSQLPropertyHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL property fixture")
	}
	propertyHTTP(t, pool)
}

func propertyHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/properties"
	ctx := t.Context()
	if _, err := pool.Exec(ctx, strings.Replace(propertySchema[0], `"ownerId" TEXT, `, "", 1)); err != nil {
		t.Fatal("could not initialize pre-ownership property schema")
	}
	legacy := randomID()
	if _, err := pool.Exec(ctx, `INSERT INTO "properties" ("id","name","slug","addressLine1","city","countryCode","status")
		VALUES ($1,'Go legacy','go-legacy','Go street','Go town','EE','active')`, legacy); err != nil {
		t.Fatal("could not initialize legacy property")
	}
	f := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser, ResourceProperty}})
	owner, ownerID := f.signup("go-property-owner")
	foreign, otherID := f.signup("go-property-foreign")
	checkError := func(response *httptest.ResponseRecorder, suffix string) {
		t.Helper()
		var errorBody httpmiddleware.ErrorBody
		if json.Unmarshal(response.Body.Bytes(), &errorBody) != nil || errorBody.Error == "" || errorBody.ErrorKey != "property.error."+suffix {
			t.Fatalf("property response did not contain %s", suffix)
		}
	}
	read := func(response *httptest.ResponseRecorder) property.Property {
		t.Helper()
		var result property.Property
		if json.Unmarshal(response.Body.Bytes(), &result) != nil || !isID(result.ID) || result.Slug == "" ||
			result.CreatedAt == "" || result.UpdatedAt == "" {
			t.Fatal("property result did not have its wire identity and timestamps")
		}
		return result
	}
	if result := read(f.call(200, "GET", root+"/"+legacy, "", "")); result.OwnerID != nil || result.Status != property.Active {
		t.Fatal("legacy migration assigned a tenant or discarded a published property")
	}
	checkError(f.call(403, "PATCH", root+"/"+legacy, owner, `{"status":"draft"}`), "forbidden")
	checkError(f.call(401, "POST", root, "", "{}"), "unauthorized")
	checkError(f.call(400, "POST", root, owner, "{}"), "nameRequired")
	checkError(f.call(400, "POST", root, owner, `{"name":"Go missing address"}`), "addressRequired")
	missing := httptest.NewRequest(http.MethodGet, root+"/"+randomID(), nil)
	missing.Header.Set("Accept-Language", "de;q=0.3, fr-CA;q=0.9")
	localized := httptest.NewRecorder()
	f.runtime.ServeHTTP(localized, missing)
	var localizedError httpmiddleware.ErrorBody
	if localized.Code != http.StatusNotFound || json.Unmarshal(localized.Body.Bytes(), &localizedError) != nil ||
		localizedError.ErrorKey != "property.error.notFound" || localizedError.Error != "Propriété introuvable" ||
		!strings.Contains(strings.Join(localized.Header().Values("Vary"), ","), "Accept-Language") {
		t.Fatal("property route lost its synced locale or translation response metadata")
	}
	const location = `"addressLine1":" Go street ","city":" Go town ","countryCode":" ee "`
	checkError(f.call(400, "POST", root, owner, `{"name":"👋",`+location+`}`), "invalidName")
	first := read(f.call(201, "POST", root, owner, `{"name":" Go café ","ownerId":"`+otherID+`",`+location+
		`,"latitude":59.4,"longitude":24.7,"coverImageUrl":"/go-listing.jpg","unitCount":900}`))
	second := read(f.call(201, "POST", root, foreign, `{"name":"Go cafe",`+location+`}`))
	if first.OwnerID == nil || *first.OwnerID != ownerID || first.Status != property.Draft || first.Type != property.Apartment ||
		first.Name != "Go café" || first.Slug != "go-cafe" || second.Slug != "go-cafe-2" || first.AddressLine1 != "Go street" ||
		first.CountryCode != "EE" || first.UnitCount != 0 || first.Latitude == nil || *first.Latitude != 59.4 {
		t.Fatal("creation lost trusted ownership, slug uniqueness, defaults or address normalization")
	}
	var list property.Page
	if json.Unmarshal(f.call(200, "GET", root+"?status=draft&perPage=1", owner, "").Body.Bytes(), &list) != nil ||
		len(list.Data) != 1 || list.Data[0].ID != first.ID || list.Page != 1 || list.PerPage != 1 {
		t.Fatal("private property filter crossed a tenant or lost pagination")
	}
	if json.Unmarshal(f.call(200, "GET", root+"?status=draft", "", "").Body.Bytes(), &list) != nil ||
		len(list.Data) != 1 || list.Data[0].ID != legacy {
		t.Fatal("anonymous status filter exposed an unpublished listing")
	}
	path := root + "/" + first.ID
	checkError(f.call(404, "GET", path, foreign, ""), "notFound")
	checkError(f.call(403, "PATCH", path, foreign, `{"status":"active"}`), "forbidden")
	checkError(f.call(403, "DELETE", path, foreign, ""), "forbidden")
	for _, relation := range []string{"units", "photos", "amenities"} {
		checkError(f.call(404, "GET", path+"/"+relation, "", ""), "notFound")
		checkError(f.call(403, "POST", path+"/"+relation, foreign, "{}"), "forbidden")
	}
	checkError(f.call(400, "POST", path+"/units", owner, `{"name":" "}`), "unitNameRequired")
	checkError(f.call(400, "POST", path+"/photos", owner, `{"url":"javascript:alert(1)"}`), "photoUrlRequired")
	checkError(f.call(400, "POST", path+"/amenities", owner, `{"code":"go-wifi"}`), "amenityFieldsRequired")
	var amenity property.Amenity
	result := f.call(201, "POST", path+"/amenities", owner, `{"code":" go-wifi ","label":" Go WiFi "}`)
	if json.Unmarshal(result.Body.Bytes(), &amenity) != nil || amenity.Code != "go-wifi" || amenity.PropertyID != first.ID {
		t.Fatal("amenity did not preserve the scoped parent")
	}
	checkError(f.call(409, "POST", path+"/amenities", owner, `{"code":"go-wifi","label":"Go duplicate"}`), "amenityExists")
	f.call(201, "POST", path+"/photos", owner, `{"url":"https://example.test/go-high.jpg","position":10}`)
	f.call(201, "POST", path+"/photos", owner, `{"url":"/go-low.jpg","position":-5}`)
	codes := make(chan int, 2)
	gate := make(chan struct{})
	attempt := func(body string) {
		<-gate
		request := httptest.NewRequest(http.MethodPost, path+"/units", strings.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+owner)
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		f.runtime.ServeHTTP(response, request)
		codes <- response.Code
	}
	go attempt(`{"name":"Go unit A","bedrooms":0,"floor":-1,"areaSquareMetres":14.25}`)
	go attempt(`{"name":"Go unit B","isAvailable":false}`)
	close(gate)
	left, right := <-codes, <-codes
	if left != 201 || right != 201 {
		t.Fatalf("concurrent property unit creation returned %d and %d", left, right)
	}
	published := read(f.call(200, "PATCH", path, owner, `{"status":"active","type":"hotel","countryCode":"fi","latitude":null,`+
		`"addressLine2":"Go suite","name":"Go renamed","slug":"go-forged","ownerId":"`+otherID+`"}`))
	if published.UnitCount != 2 || published.Latitude != nil || published.CountryCode != "FI" || published.Type != property.Hotel ||
		published.Slug != first.Slug || published.OwnerID == nil || *published.OwnerID != ownerID || published.Longitude == nil {
		t.Fatal("property patch lost unit count, immutable scope or nullable fields")
	}
	var units []property.Unit
	if json.Unmarshal(f.call(200, "GET", path+"/units", "", "").Body.Bytes(), &units) != nil || len(units) != 2 {
		t.Fatal("published property unit list was not public")
	}
	for _, unit := range units {
		if unit.PropertyID != first.ID || (unit.Name == "Go unit A" && (unit.Bedrooms == nil || *unit.Bedrooms != 0 ||
			unit.Floor == nil || *unit.Floor != -1 || unit.AreaSquareMetres == nil || *unit.AreaSquareMetres != 14.25 || !unit.IsAvailable)) ||
			(unit.Name == "Go unit B" && unit.IsAvailable) {
			t.Fatal("unit response lost scope, nullable values or explicit availability")
		}
	}
	var photos []property.Photo
	if json.Unmarshal(f.call(200, "GET", path+"/photos", "", "").Body.Bytes(), &photos) != nil || len(photos) != 2 ||
		photos[0].Position != -5 || photos[0].URL != "/go-low.jpg" {
		t.Fatal("published photos were not in display order")
	}
	f.call(200, "GET", path+"/amenities", foreign, "")
	f.call(204, "DELETE", path, owner, "")
	checkError(f.call(404, "GET", path, owner, ""), "notFound")
	checkError(f.call(404, "GET", path+"/units", "", ""), "notFound")
	checkError(f.call(404, "POST", path+"/photos", owner, `{"url":"/go-after-delete.jpg"}`), "notFound")
	if count, err := pool.Query(ctx, `SELECT "id" FROM "properties" WHERE "id"=$1 AND "deletedAt" IS NOT NULL`, first.ID); err != nil || len(count.Values) != 1 {
		t.Fatal("property deletion did not persist a soft-delete timestamp")
	}
}
