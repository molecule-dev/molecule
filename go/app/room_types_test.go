package app

import (
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/roomtype"
)

func TestSQLiteRoomTypeHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-room-types.sqlite"))
	if err != nil {
		t.Fatal("could not initialize SQLite room type fixture")
	}
	roomTypeHTTP(t, pool)
}

func TestPostgreSQLRoomTypeHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("could not initialize PostgreSQL room type fixture")
	}
	roomTypeHTTP(t, pool)
}

func roomTypeHTTP(t *testing.T, pool database.Pool) {
	const root = "/api/room-types"
	access := custom.New(custom.Config{})
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, Resources: []Resource{ResourceUser, ResourceRoomType}})
	admin, adminID := f.signup("go-room-admin")
	unprivileged, _ := f.signup("go-room-outsider")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-room-manager",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "roomType"}}})
	if err != nil || access.Assign(t.Context(), "user:"+adminID, role.Name, "") != nil {
		t.Fatal("room management policy could not be assigned")
	}
	checkError := func(response *httptest.ResponseRecorder, suffix string) {
		t.Helper()
		var errorBody httpmiddleware.ErrorBody
		if json.Unmarshal(response.Body.Bytes(), &errorBody) != nil || errorBody.Error == "" || errorBody.ErrorKey != "roomType.error."+suffix {
			t.Fatalf("room type response did not contain %s", suffix)
		}
	}
	read := func(response *httptest.ResponseRecorder) roomtype.RoomType {
		t.Helper()
		var result roomtype.RoomType
		if json.Unmarshal(response.Body.Bytes(), &result) != nil || !isID(result.ID) || result.CreatedAt == "" || result.UpdatedAt == "" {
			t.Fatal("room type did not return its wire identity and timestamps")
		}
		return result
	}
	const input = `{"propertyId":"go-hotel","name":"Go family","description":"Go adjacent room","capacity":5.0,"baseRateCents":1.52e4,` +
		`"currency":"EUR","totalUnits":2e0,"photos":["https://example.test/go-suite"],"metadata":{"floor":"go-ground"}}`
	checkError(f.call(401, "POST", root, "", input), "unauthorized")
	checkError(f.call(403, "POST", root, unprivileged, input), "forbidden")
	checkError(f.call(400, "POST", root, admin, `{"name":"Go missing property"}`), "fieldsRequired")
	checkError(f.call(400, "POST", root, admin, `{"capacity":"go-invalid","name":"Go missing property","currency":"EUR"}`), "fieldsRequired")
	checkError(f.call(400, "POST", root, admin, `{"baseRateCents":"go-invalid","capacity":0,"propertyId":"go-hotel","name":"Go suite","currency":"EUR","totalUnits":2}`), "invalidCapacity")
	missingCapacity := f.call(400, "POST", root, admin, `{"name":"Go missing capacity","propertyId":"go-hotel","currency":"EUR","baseRateCents":0,"totalUnits":0}`)
	checkError(missingCapacity, "invalidCapacity")
	if missingCapacity.Body.String() != `{"error":"Invalid room-type payload","errorKey":"roomType.error.invalidCapacity"}` {
		t.Fatal("room creation changed the validation fallback text")
	}
	visible := read(f.call(201, "POST", root, admin, input))
	if visible.PropertyID != "go-hotel" || !visible.Active || visible.BaseRateCents != 15200 || visible.TotalUnits != 2 || visible.Currency != "EUR" ||
		visible.Amenities == nil || len(visible.Amenities) != 0 || len(visible.Photos) != 1 || visible.Metadata == nil {
		t.Fatal("room creation lost minor units, public defaults or collection types")
	}
	inactive := read(f.call(201, "POST", root, admin,
		`{"propertyId":"go-hotel","name":"Go archive","capacity":6,"baseRateCents":0,"currency":"EUR","totalUnits":0,"active":false,"metadata":{}}`))
	other := read(f.call(201, "POST", root, admin,
		`{"propertyId":"go-other","name":"Go elsewhere","capacity":8,"baseRateCents":0,"currency":"EUR","totalUnits":0,"active":null}`))
	if !other.Active {
		t.Fatal("an explicit null active value did not select the documented create default")
	}
	if inactive.Active || inactive.Metadata == nil || len(*inactive.Metadata) != 0 {
		t.Fatal("room creation did not preserve explicit false or empty object")
	}
	var result roomtype.Page
	list := f.call(200, "GET", root+"?propertyId=go-hotel&minCapacity=4&activeOnly=false&limit=1", "", "")
	if json.Unmarshal(list.Body.Bytes(), &result) != nil || result.Page != 1 || result.Limit != 1 || result.Total != 2 ||
		len(result.Data) != 1 || result.Data[0].ID != inactive.ID {
		t.Fatal("public listing lost property, capacity, sorting, or pagination")
	}
	list = f.call(200, "GET", root+"?propertyId=go-hotel&activeOnly=true&minCapacity=5", "", "")
	if json.Unmarshal(list.Body.Bytes(), &result) != nil || result.Total != 1 || len(result.Data) != 1 || result.Data[0].ID != visible.ID {
		t.Fatal("public active-only query included an inactive room type")
	}
	list = f.call(200, "GET", root+"?propertyId=go-hotel&propertyId=go-other&activeOnly=true&activeOnly=false", "", "")
	if json.Unmarshal(list.Body.Bytes(), &result) != nil || result.Total != 3 {
		t.Fatal("repeated string and boolean query fields selected an unintended listing filter")
	}
	list = f.call(200, "GET", root+"?minCapacity=%EF%BB%BF8", "", "")
	if json.Unmarshal(list.Body.Bytes(), &result) != nil || result.Total != 1 || len(result.Data) != 1 || result.Data[0].ID != other.ID {
		t.Fatal("the room filter did not apply a decimal after JavaScript whitespace")
	}
	if publicRoom := read(f.call(200, "GET", root+"/"+inactive.ID, "", "")); publicRoom.ID != inactive.ID {
		t.Fatal("direct read changed public catalog behavior")
	}
	path := root + "/" + visible.ID
	checkError(f.call(403, "PATCH", path, unprivileged, `{"baseRateCents":0}`), "forbidden")
	checkError(f.call(403, "PATCH", path, unprivileged, `{"isAdmin":true,"roles":["admin"],"baseRateCents":0}`), "forbidden")
	tokens, err := jwt.GetProvider(f.runtime.Registry())
	if err != nil {
		t.Fatal(err)
	}
	identity, err := tokens.Verify(unprivileged, time.Now())
	if err != nil {
		t.Fatal("the fixture session could not be verified")
	}
	for _, claims := range []jwt.AuthorizationClaims{
		{IsAdmin: true}, {Role: "admin"}, {Roles: []string{"guest", "admin"}},
		{Permissions: []string{"admin"}}, {Permissions: []string{roomtype.AdminPermission}},
	} {
		identity.Authorization = &claims
		token, err := tokens.Sign(identity)
		if err != nil {
			t.Fatal("the fixture session signer rejected an application role")
		}
		if result := read(f.call(200, "PATCH", path, token, `{"description":"go-admin claim"}`)); result.Description != "go-admin claim" {
			t.Fatal("a verified application claim could not administer room types")
		}
	}
	identity.Authorization = &jwt.AuthorizationClaims{Permissions: []string{"go-other:manage"}}
	limited, err := tokens.Sign(identity)
	if err != nil {
		t.Fatal(err)
	}
	checkError(f.call(403, "PATCH", path, limited, `{"baseRateCents":0}`), "forbidden")
	identity.Authorization = &jwt.AuthorizationClaims{IsAdmin: true}
	privileged := identity
	privileged.IssuedAt = time.Now().Add(-time.Hour)
	privileged.ExpiresAt = time.Now().Add(2 * time.Minute)
	short, err := tokens.Sign(privileged)
	if err != nil {
		t.Fatal(err)
	}
	if result := f.call(200, "PATCH", path, short, `{"description":"go-short privilege"}`); result.Header().Get("Authorization") != "" || result.Header().Get("Set-Cookie") != "" {
		t.Fatal("the application silently reissued a privileged session")
	}
	identity.DeviceID = "00000000-0000-0000-0000-000000000000"
	inactiveDevice, err := tokens.Sign(identity)
	if err != nil {
		t.Fatal(err)
	}
	checkError(f.call(401, "PATCH", path, inactiveDevice, `{"baseRateCents":0}`), "unauthorized")
	checkError(f.call(403, "DELETE", path, unprivileged, ""), "forbidden")
	checkError(f.call(400, "PATCH", path, admin, `{"capacity":0}`), "invalidCapacity")
	checkError(f.call(400, "PATCH", path, admin, `{"capacity":"four"}`), "invalidCapacity")
	checkError(f.call(400, "PATCH", path, admin, `{"totalUnits":"go-invalid","baseRateCents":-1,"capacity":0}`), "invalidCapacity")
	checkError(f.call(400, "PATCH", path, admin, `{"baseRateCents":-1}`), "invalidRate")
	checkError(f.call(400, "PATCH", path, admin, `{"totalUnits":2147483648}`), "invalidTotalUnits")
	updated := read(f.call(200, "PATCH", path, admin,
		`{"propertyId":"go-forged","description":null,"baseRateCents":0,"totalUnits":0,"amenities":["go-wifi"],"metadata":null}`))
	if updated.PropertyID != visible.PropertyID || updated.Description != "" || updated.Metadata != nil || updated.BaseRateCents != 0 ||
		updated.TotalUnits != 0 || len(updated.Photos) != 1 || len(updated.Amenities) != 1 || updated.UpdatedAt != visible.UpdatedAt {
		t.Fatal("room patch lost immutable parent or explicit zero/null fields")
	}
	if noOp := read(f.call(200, "PATCH", path, admin, `{"propertyId":"go-no-op"}`)); noOp.UpdatedAt != updated.UpdatedAt || noOp.PropertyID != updated.PropertyID {
		t.Fatal("an empty room-type patch changed a stored field or timestamp")
	}
	if err := access.Revoke(t.Context(), "user:"+adminID, role.Name, ""); err != nil {
		t.Fatal("could not revoke room management policy")
	}
	checkError(f.call(403, "DELETE", path, admin, ""), "forbidden")
	if err := access.Assign(t.Context(), "user:"+adminID, role.Name, ""); err != nil {
		t.Fatal("could not restore room management policy")
	}
	f.call(204, "DELETE", path, admin, "")
	checkError(f.call(404, "GET", path, "", ""), "notFound")
	checkError(f.call(404, "DELETE", path, admin, ""), "notFound")
}
