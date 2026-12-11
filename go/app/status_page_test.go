package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/postgresql"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/permissions/custom"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/statuspage"
)

func TestSQLiteStatusPageHTTP(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-status-page.sqlite"))
	if err != nil {
		t.Fatal("SQLite fixture could not open")
	}
	statusPageHTTP(t, pool)
}

func TestPostgreSQLStatusPageHTTP(t *testing.T) {
	pool, err := postgresql.Open(t.Context(), dbtest.PostgreSQLURL(t))
	if err != nil {
		t.Fatal("PostgreSQL fixture could not open")
	}
	statusPageHTTP(t, pool)
}

func statusPageHTTP(t *testing.T, pool database.Pool) {
	const home = "/api/status"
	const catalog = home + "/services"
	const incidents = home + "/incidents"
	access := custom.New(custom.Config{})
	sink := &capturedAnalytics{events: make(chan analytics.Event, 32)}
	claimActors := make(map[string]statuspage.AdminClaims)
	resolveClaims := func(_ context.Context, actor string) (statuspage.AdminClaims, error) {
		if claims, ok := claimActors[actor]; ok {
			return claims, nil
		}
		return statuspage.AdminClaims{}, errors.New("test claims service unavailable")
	}
	f := newResourceFixture(t, Config{Database: pool, Permissions: access, Analytics: sink,
		StatusPageAdminClaims: resolveClaims,
		Resources:             []Resource{ResourceUser, ResourceStatusPage}})
	t.Cleanup(func() { _ = f.runtime.Close() })
	admin, id := f.signup("go-status-admin")
	outsider, _ := f.signup("go-status-outsider")
	role, err := access.CreateRole(t.Context(), permissions.CreateRole{Name: "go-status-managers",
		Permissions: []permissions.Permission{{Action: "manage", Resource: "status"}},
	})
	if err != nil || access.Assign(t.Context(), "user:"+id, role.Name, "") != nil {
		t.Fatal("status page management policy could not be assigned")
	}
	service := func(body []byte) statuspage.Service {
		t.Helper()
		var result struct{ Props statuspage.Service }
		if err := json.Unmarshal(body, &result); err != nil || !isID(result.Props.ID) {
			t.Fatal("service endpoint did not return its props envelope")
		}
		return result.Props
	}
	health := func() statuspage.Health {
		t.Helper()
		var result statuspage.Health
		if err := json.Unmarshal(f.call(200, "GET", home, "", "").Body.Bytes(), &result); err != nil ||
			result.Services == nil || result.CheckedAt == "" {
			t.Fatal("health endpoint did not return its wire fields")
		}
		return result
	}
	incident := func(body []byte) statuspage.Incident {
		t.Helper()
		var result struct{ Props statuspage.Incident }
		if err := json.Unmarshal(body, &result); err != nil || !isID(result.Props.ID) {
			t.Fatal("incident endpoint did not return its props envelope")
		}
		return result.Props
	}
	request := `{"name":"Go API","url":"https://example.com/go-api"}`
	validation := func(method, route, data, message string) {
		t.Helper()
		response := f.call(400, method, route, admin, data)
		var body struct{ Error, ErrorKey string }
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || body.ErrorKey != "status.error.validationFailed" ||
			body.Error != "Validation failed: "+message {
			t.Fatal("status page did not return the translated field validation contract")
		}
	}
	if response := f.call(401, "POST", catalog, "", request); response.Body.String() != `{"error":"Unauthorized.","errorKey":"resource.error.unauthorized"}` {
		t.Fatal("the status admin gate returned a different authorization error")
	}
	f.call(403, "POST", catalog, outsider, request)
	f.call(404, "GET", catalog+"/go-invalid", "", "")
	validation("POST", catalog, `{"name":"Go invalid","url":"file:///tmp/go-invalid"}`, "url: Invalid URL")
	validation("POST", catalog, `false`, ": Invalid input: expected object, received boolean")
	validation("POST", catalog, `{"name":2,"url":"invalid","method":"PUT","expectedStatus":204.1,"timeoutMs":"133","intervalMs":null,"groupName":false,"enabled":1}`,
		`name: Invalid input: expected string, received number, url: Invalid URL, method: Invalid option: expected one of "GET"|"HEAD"|"POST", expectedStatus: Invalid input: expected int, received number, timeoutMs: Invalid input: expected number, received string, intervalMs: Invalid input: expected number, received null, groupName: Invalid input: expected string, received boolean, enabled: Invalid input: expected boolean, received number`)
	validation("POST", incidents, `{"serviceId":"invalid","title":null,"description":false,"severity":"other","startedAt":"go-bad"}`,
		`serviceId: Invalid UUID, title: Invalid input: expected string, received null, description: Invalid input: expected string, received boolean, severity: Invalid option: expected one of "minor"|"major"|"critical", status: Invalid option: expected one of "investigating"|"identified"|"monitoring"|"resolved", startedAt: Invalid ISO datetime`)
	api := service(f.call(201, "POST", catalog, admin, request).Body.Bytes())
	if api.Method != "GET" || api.ExpectedStatus != 200 || api.TimeoutMS != 10_000 || api.IntervalMS != 60_000 || !api.Enabled ||
		api.GroupName != nil {
		t.Fatal("service did not preserve the status page defaults")
	}
	worker := service(f.call(201, "POST", catalog, admin, `{"name":"Go background","url":"https://example.com/go-background","enabled":false}`).Body.Bytes())
	if initial := health(); initial.Status != uptime.Operational || len(initial.Services) != 1 || initial.Services[0].Status != "unknown" {
		t.Fatal("unobserved or disabled service rendered an incorrect system status")
	}
	apiPath := catalog + "/" + api.ID
	updated := service(f.call(200, "PATCH", apiPath, admin, `{"method":"HEAD","groupName":"Go group","expectedStatus":204.0}`).Body.Bytes())
	if updated.Method != "HEAD" || updated.ExpectedStatus != 204 || updated.GroupName == nil || *updated.GroupName != "Go group" {
		t.Fatal("service patch did not persist the editable props")
	}

	store := pool.(database.Stores).DataStore()
	old := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	recent := old.Add(time.Minute)
	insert := func(table string, record database.Record) {
		t.Helper()
		record["id"] = uuid.New()
		if _, err := store.Create(t.Context(), table, record); err != nil {
			t.Fatalf("could not initialize %s fixture", table)
		}
	}
	insert("checks", database.Record{"serviceId": api.ID, "status": "up", "httpStatus": 204, "latencyMs": 12, "checkedAt": old})
	insert("checks", database.Record{"serviceId": api.ID, "status": "down", "httpStatus": 503, "latencyMs": 180, "checkedAt": recent})
	insert("checks", database.Record{"serviceId": worker.ID, "status": "down", "checkedAt": recent})
	if current := health(); current.Status != uptime.Down || len(current.Services) != 1 || current.Services[0].ID != api.ID ||
		current.Services[0].LatencyMS == nil || *current.Services[0].LatencyMS != 180 {
		t.Fatal("health rollup did not reflect the latest enabled service measurement")
	}
	var summaries []statuspage.Summary
	if err := json.Unmarshal(f.call(200, "GET", catalog, "", "").Body.Bytes(), &summaries); err != nil || len(summaries) != 2 ||
		summaries[0].ID != api.ID || summaries[0].LatestCheck == nil || summaries[0].LatestCheck.Status != "down" {
		t.Fatal("public catalog did not expose both services and latest checks")
	}
	var detail struct{ Props statuspage.Detail }
	if err := json.Unmarshal(f.call(200, "GET", apiPath, "", "").Body.Bytes(), &detail); err != nil || detail.Props.ID != api.ID ||
		len(detail.Props.RecentChecks) != 2 || detail.Props.RecentChecks[0].Status != "down" || detail.Props.RecentChecks[1].Status != "up" {
		t.Fatal("service detail did not include sorted recent checks")
	}

	createIncident := fmt.Sprintf(`{"serviceId":%q,"title":"Go outage","severity":"major","status":"investigating","startedAt":%q}`, api.ID, old.Format(time.RFC3339))
	f.call(403, "POST", incidents, outsider, createIncident)
	report := incident(f.call(201, "POST", incidents, admin, createIncident).Body.Bytes())
	if report.ServiceID != api.ID || report.AutoDetected || report.ResolvedAt != nil || report.Status != "investigating" {
		t.Fatal("incident defaults and foreign service reference drifted")
	}
	progress := fmt.Sprintf(`{"status":"resolved","resolvedAt":%q}`, recent.Format(time.RFC3339))
	report = incident(f.call(200, "PATCH", incidents+"/"+report.ID, admin, progress).Body.Bytes())
	if report.Status != "resolved" || report.ResolvedAt == nil || report.Severity != "major" {
		t.Fatal("incident update did not persist resolution details")
	}
	var listed []statuspage.Incident
	if err := json.Unmarshal(f.call(200, "GET", incidents+"?status=resolved&limit=1", "", "").Body.Bytes(), &listed); err != nil ||
		len(listed) != 1 || listed[0].ID != report.ID {
		t.Fatal("public incident status filter did not preserve the resolved entry")
	}
	for _, query := range []string{"?limit=0x10&offset=0b1", "?status=resolved&status=investigating"} {
		if response := f.call(200, "GET", incidents+query, "", ""); response.Body.String() != `[]` {
			t.Errorf("incident query %s did not keep its coercion and filtering contract", query)
		}
	}

	insert("uptimeWindows", database.Record{"serviceId": api.ID, "window": "1h", "uptimePct": 99.875,
		"totalChecks": 8, "upChecks": 7, "avgLatencyMs": 30.5})
	var uptimeList []statuspage.Window
	if err := json.Unmarshal(f.call(200, "GET", home+"/uptime?serviceId="+api.ID, "", "").Body.Bytes(), &uptimeList); err != nil ||
		len(uptimeList) != 1 || uptimeList[0].UptimePct != 99.875 || uptimeList[0].AvgLatencyMS != 30.5 || uptimeList[0].UpChecks != 7 {
		t.Fatal("uptime windows lost their exact numeric values")
	}
	if response := f.call(200, "GET", home+"/uptime?serviceId="+api.ID+"&serviceId="+worker.ID, "", ""); response.Body.String() != `[]` {
		t.Fatal("a repeated service identifier selected an arbitrary uptime record")
	}
	f.call(403, "DELETE", apiPath, outsider, "")
	if removed := f.call(200, "DELETE", apiPath, admin, ""); !strings.Contains(removed.Body.String(), api.ID) {
		t.Fatal("removed service did not return the props identity")
	}
	f.call(404, "GET", apiPath, "", "")
	if count, err := store.Count(t.Context(), "incidents", nil); err != nil || count != 0 {
		t.Fatal("service removal did not cascade dependent incident records")
	}
	for _, eventName := range []string{
		"user.signup", "user.signup", "service.created", "service.created", "service.updated", "incident.created", "incident.updated", "service.deleted",
	} {
		select {
		case received := <-sink.events:
			if received.Name != eventName || received.Properties["url"] != nil {
				t.Fatal("status analytics emitted wrong event or disclosed monitored URL")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("status analytics event was not delivered")
		}
	}
	f.call(403, "POST", catalog, outsider, `{"name":"go-injected","url":"https://example.com/go-injected","isAdmin":true,"roles":["admin"]}`)
	for i, claims := range []statuspage.AdminClaims{
		{IsAdmin: true}, {Role: "admin"}, {Roles: []string{"support", "admin"}},
		{Permissions: []string{"admin"}}, {Permissions: []string{statuspage.AdminPermission}},
	} {
		slug := fmt.Sprintf("go-status-claims-%d", i)
		token, actor := f.signup(slug)
		claimActors[actor] = claims
		created := service(f.call(201, "POST", catalog, token, fmt.Sprintf(`{"name":%q,"url":%q}`, slug, "https://example.com/"+slug)).Body.Bytes())
		f.call(200, "DELETE", catalog+"/"+created.ID, token, "")
	}
	tokens, err := jwt.GetProvider(f.runtime.Registry())
	if err != nil {
		t.Fatal(err)
	}
	session, err := tokens.Verify(outsider, time.Now())
	if err != nil {
		t.Fatal("the status fixture session could not be verified")
	}
	for _, item := range []struct {
		permission string
		status     int
	}{{"roomType:manage", 403}, {statuspage.AdminPermission, 201}} {
		session.Authorization = &jwt.AuthorizationClaims{Permissions: []string{item.permission}}
		bound, err := tokens.Sign(session)
		if err != nil {
			t.Fatal(err)
		}
		result := f.call(item.status, "POST", catalog, bound, `{"name":"go-signed claim","url":"https://example.com/go-signed-claim"}`)
		if item.status == 201 {
			f.call(200, "DELETE", catalog+"/"+service(result.Body.Bytes()).ID, bound, "")
		}
	}
}
