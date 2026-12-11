// Package statuspage serves public health, incident, and uptime records.
package statuspage

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/jwt"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var (
	ErrForbidden       = errors.New("status page: permission required")
	ErrServiceNotFound = errors.New("status page: service not found")
	ErrIncidentMissing = errors.New("status page: incident not found")
	ErrInvalid         = errors.New("status page: invalid fields")
)

const (
	PermissionAction   = "manage"
	PermissionResource = "status"
	AdminPermission    = PermissionResource + ":" + PermissionAction
)

// AdminClaims are the application's trusted claims for an authenticated actor.
type AdminClaims struct {
	IsAdmin     bool
	Role        string
	Roles       []string
	Permissions []string
}

// AdminClaimsResolver reads server-controlled claims for an authenticated user ID.
type AdminClaimsResolver func(context.Context, string) (AdminClaims, error)

type Service struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	URL            string  `json:"url"`
	Method         string  `json:"method"`
	ExpectedStatus int     `json:"expectedStatus"`
	TimeoutMS      int     `json:"timeoutMs"`
	IntervalMS     int     `json:"intervalMs"`
	GroupName      *string `json:"groupName"`
	Enabled        bool    `json:"enabled"`
	CreatedAt      string  `json:"createdAt"`
	UpdatedAt      string  `json:"updatedAt"`
}

type Check struct {
	ID         string  `json:"id"`
	ServiceID  string  `json:"serviceId"`
	Status     string  `json:"status"`
	HTTPStatus *int    `json:"httpStatus"`
	LatencyMS  *int    `json:"latencyMs"`
	Error      *string `json:"error"`
	CheckedAt  string  `json:"checkedAt"`
}

type Summary struct {
	Service
	LatestCheck *Check `json:"latestCheck"`
}

type Detail struct {
	Service
	RecentChecks []Check `json:"recentChecks"`
}

type HealthEntry struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Status    string `json:"status"`
	LatencyMS *int   `json:"latencyMs"`
}

type Health struct {
	Status    uptime.Status `json:"status"`
	Services  []HealthEntry `json:"services"`
	CheckedAt string        `json:"checkedAt"`
}

type Incident struct {
	ID           string  `json:"id"`
	ServiceID    string  `json:"serviceId"`
	Title        string  `json:"title"`
	Description  *string `json:"description"`
	Severity     string  `json:"severity"`
	Status       string  `json:"status"`
	AutoDetected bool    `json:"autoDetected"`
	StartedAt    string  `json:"startedAt"`
	ResolvedAt   *string `json:"resolvedAt"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

type Window struct {
	ID           string  `json:"id"`
	ServiceID    string  `json:"serviceId"`
	Name         string  `json:"window"`
	UptimePct    float64 `json:"uptimePct"`
	TotalChecks  int     `json:"totalChecks"`
	UpChecks     int     `json:"upChecks"`
	AvgLatencyMS float64 `json:"avgLatencyMs"`
}

type ServiceInput struct {
	Name           *string                        `json:"name"`
	URL            *string                        `json:"url"`
	Method         *string                        `json:"method"`
	ExpectedStatus *int                           `json:"expectedStatus"`
	TimeoutMS      *int                           `json:"timeoutMs"`
	IntervalMS     *int                           `json:"intervalMs"`
	GroupName      resourcewire.Optional[*string] `json:"groupName"`
	Enabled        *bool                          `json:"enabled"`
}

type IncidentInput struct {
	ServiceID    *string                        `json:"serviceId"`
	Title        *string                        `json:"title"`
	Description  resourcewire.Optional[*string] `json:"description"`
	Severity     *string                        `json:"severity"`
	Status       *string                        `json:"status"`
	AutoDetected *bool                          `json:"autoDetected"`
	StartedAt    *string                        `json:"startedAt"`
	ResolvedAt   resourcewire.Optional[*string] `json:"resolvedAt"`
}

type Page struct {
	store  database.DataStore
	db     database.Pool
	access permissions.Provider
	clock  func() time.Time
	claims AdminClaimsResolver
}

func New(store database.DataStore, pool database.Pool, access permissions.Provider, clock func() time.Time) *Page {
	if clock == nil {
		clock = time.Now
	}
	return &Page{store: store, db: pool, access: access, clock: clock}
}

// WithAdminClaims returns a page that accepts a trusted claims source as well as permission grants.
func (p *Page) WithAdminClaims(resolver AdminClaimsResolver) *Page {
	configured := *p
	configured.claims = resolver
	return &configured
}

// Editor is scoped to an approved status-page administrator.
type Editor struct{ page *Page }

func (p *Page) Editor(ctx context.Context, actor string) (*Editor, error) {
	return p.SessionEditor(ctx, jwt.Claims{UserID: actor})
}

// SessionEditor accepts verified application claims and the page's configured authorization sources.
func (p *Page) SessionEditor(ctx context.Context, session jwt.Claims) (*Editor, error) {
	if session.UserID == "" {
		return nil, ErrForbidden
	}
	if session.Authorization.AllowsAdministration(AdminPermission) {
		return &Editor{page: p}, nil
	}
	if p.claims != nil {
		claims, err := p.claims(ctx, session.UserID)
		authorization := jwt.AuthorizationClaims(claims)
		if err == nil && authorization.AllowsAdministration(AdminPermission) {
			return &Editor{page: p}, nil
		}
	}
	if permissions.UserAllowed(ctx, p.access, session.UserID, PermissionAction, PermissionResource) {
		return &Editor{page: p}, nil
	}
	return nil, ErrForbidden
}

func (p *Page) ListServices(ctx context.Context) ([]Summary, error) {
	return p.withLatest(ctx, false)
}

func (p *Page) Health(ctx context.Context) (Health, error) {
	services, err := p.withLatest(ctx, true)
	if err != nil {
		return Health{}, err
	}
	result := Health{Status: uptime.Operational, CheckedAt: resourcewire.Time(p.clock()), Services: make([]HealthEntry, 0, len(services))}
	for _, service := range services {
		item := HealthEntry{ID: service.ID, Name: service.Name, Status: "unknown"}
		if service.LatestCheck != nil {
			item.Status, item.LatencyMS = service.LatestCheck.Status, service.LatestCheck.LatencyMS
			if item.Status == "down" {
				result.Status = uptime.Down
			} else if item.Status == "degraded" && result.Status == uptime.Operational {
				result.Status = uptime.Degraded
			}
		}
		result.Services = append(result.Services, item)
	}
	return result, nil
}

func (p *Page) withLatest(ctx context.Context, onlyEnabled bool) ([]Summary, error) {
	filter := ""
	if onlyEnabled {
		filter = ` WHERE s."enabled" = TRUE`
	}
	rows, err := p.db.Query(ctx, `SELECT s."id",s."name",s."url",s."method",s."expectedStatus",s."timeoutMs",
		s."intervalMs",s."groupName",s."enabled",s."createdAt",s."updatedAt",
		c."id",c."serviceId",c."status",c."httpStatus",c."latencyMs",c."error",c."checkedAt"
		FROM "services" s LEFT JOIN "checks" c ON c."id" = (
			SELECT k."id" FROM "checks" k WHERE k."serviceId"=s."id" ORDER BY k."checkedAt" DESC,k."id" ASC LIMIT 1
		)`+filter+` ORDER BY s."name" ASC,s."id" ASC`)
	if err != nil {
		return nil, err
	}
	result := make([]Summary, 0, len(rows.Values))
	for _, values := range rows.Values {
		if len(rows.Fields) != 18 || len(values) != 18 {
			return nil, errors.New("status page: malformed service check row")
		}
		item := Summary{Service: service(fields(rows, values, 0, 11))}
		if values[11] != nil {
			last := check(fields(rows, values, 11, 18))
			item.LatestCheck = &last
		}
		result = append(result, item)
	}
	return result, nil
}

func (p *Page) Service(ctx context.Context, id string) (Detail, error) {
	if !uuid.Valid(id) {
		return Detail{}, ErrServiceNotFound
	}
	row, err := p.store.FindByID(ctx, "services", id)
	if err != nil {
		return Detail{}, err
	}
	if row == nil {
		return Detail{}, ErrServiceNotFound
	}
	limit := 50
	checks, err := p.store.FindMany(ctx, "checks", database.FindOptions{Where: []database.Condition{equal("serviceId", id)},
		Order: []database.Order{{Field: "checkedAt", Descending: true}, {Field: "id"}}, Limit: &limit,
	})
	if err != nil {
		return Detail{}, err
	}
	result := Detail{Service: service(row), RecentChecks: make([]Check, 0, len(checks))}
	for _, row := range checks {
		result.RecentChecks = append(result.RecentChecks, check(row))
	}
	return result, nil
}

func (p *Page) Incidents(ctx context.Context, status string, limit, offset int) ([]Incident, error) {
	var filter []database.Condition
	if status != "" {
		filter = []database.Condition{equal("status", status)}
	}
	if limit == 0 {
		limit = 50
	}
	limit, offset = min(1000, max(1, limit)), max(0, offset)
	rows, err := p.store.FindMany(ctx, "incidents", database.FindOptions{Where: filter,
		Order: []database.Order{{Field: "startedAt", Descending: true}, {Field: "id"}}, Limit: &limit, Offset: offset,
	})
	if err != nil {
		return nil, err
	}
	out := make([]Incident, 0, len(rows))
	for _, row := range rows {
		out = append(out, incident(row))
	}
	return out, nil
}

func (p *Page) Windows(ctx context.Context, serviceID string) ([]Window, error) {
	var filter []database.Condition
	if serviceID != "" {
		if !uuid.Valid(serviceID) {
			return []Window{}, nil
		}
		filter = []database.Condition{equal("serviceId", serviceID)}
	}
	rows, err := p.store.FindMany(ctx, "uptimeWindows", database.FindOptions{Where: filter,
		Select: []string{"id", "serviceId", "window", "uptimePct", "totalChecks", "upChecks", "avgLatencyMs"},
		AsText: []string{"uptimePct", "avgLatencyMs"}, Order: []database.Order{{Field: "serviceId"}, {Field: "window"}},
	})
	if err != nil {
		return nil, err
	}
	out := make([]Window, 0, len(rows))
	for _, row := range rows {
		out = append(out, Window{ID: resourcewire.ID(row["id"]), ServiceID: resourcewire.ID(row["serviceId"]),
			Name: str(row["window"]), UptimePct: float(row["uptimePct"]), AvgLatencyMS: float(row["avgLatencyMs"]),
			TotalChecks: integer(row["totalChecks"]), UpChecks: integer(row["upChecks"]),
		})
	}
	return out, nil
}

func (e *Editor) CreateService(ctx context.Context, input ServiceInput) (Service, error) {
	if e == nil || e.page == nil {
		return Service{}, ErrForbidden
	}
	values, err := input.values(true)
	if err != nil {
		return Service{}, err
	}
	values["id"] = uuid.New()
	now := e.page.clock().UTC()
	values["createdAt"], values["updatedAt"] = now, now
	result, err := e.page.store.Create(ctx, "services", values)
	if err != nil {
		return Service{}, err
	}
	if result.Data == nil {
		return Service{}, errors.New("status page: database omitted the created service")
	}
	return service(result.Data), nil
}

func (e *Editor) UpdateService(ctx context.Context, id string, input ServiceInput) (Service, error) {
	if e == nil || e.page == nil {
		return Service{}, ErrForbidden
	}
	if !uuid.Valid(id) {
		return Service{}, ErrServiceNotFound
	}
	values, err := input.values(false)
	if err != nil {
		return Service{}, err
	}
	values["updatedAt"] = e.page.clock().UTC()
	result, err := e.page.store.UpdateByID(ctx, "services", id, values)
	if err != nil || result.Data == nil {
		if err == nil {
			err = ErrServiceNotFound
		}
		return Service{}, err
	}
	return service(result.Data), nil
}

func (e *Editor) DeleteService(ctx context.Context, id string) error {
	if e == nil || e.page == nil {
		return ErrForbidden
	}
	if !uuid.Valid(id) {
		return ErrServiceNotFound
	}
	result, err := e.page.store.DeleteByID(ctx, "services", id)
	if err != nil {
		return err
	}
	if result.Affected != 1 {
		return ErrServiceNotFound
	}
	return nil
}

func (e *Editor) CreateIncident(ctx context.Context, input IncidentInput) (Incident, error) {
	if e == nil || e.page == nil {
		return Incident{}, ErrForbidden
	}
	data, err := input.values(true)
	if err != nil {
		return Incident{}, err
	}
	data["id"] = uuid.New()
	now := e.page.clock().UTC()
	data["createdAt"], data["updatedAt"] = now, now
	result, err := e.page.store.Create(ctx, "incidents", data)
	if err != nil {
		return Incident{}, err
	}
	if result.Data == nil {
		return Incident{}, errors.New("status page: database omitted the created incident")
	}
	return incident(result.Data), nil
}

func (e *Editor) UpdateIncident(ctx context.Context, id string, input IncidentInput) (Incident, error) {
	if e == nil || e.page == nil {
		return Incident{}, ErrForbidden
	}
	if !uuid.Valid(id) {
		return Incident{}, ErrIncidentMissing
	}
	data, err := input.values(false)
	if err != nil {
		return Incident{}, err
	}
	data["updatedAt"] = e.page.clock().UTC()
	result, err := e.page.store.UpdateByID(ctx, "incidents", id, data)
	if err != nil || result.Data == nil {
		if err == nil {
			err = ErrIncidentMissing
		}
		return Incident{}, err
	}
	return incident(result.Data), nil
}

func (input ServiceInput) values(create bool) (database.Record, error) {
	data := make(database.Record)
	if create && (input.Name == nil || input.URL == nil) {
		return nil, ErrInvalid
	}
	if input.Name != nil {
		if strings.TrimSpace(*input.Name) == "" || len(*input.Name) > 255 {
			return nil, ErrInvalid
		}
		data["name"] = *input.Name
	}
	if input.URL != nil {
		if _, err := uptime.Target(*input.URL); err != nil {
			return nil, ErrInvalid
		}
		data["url"] = *input.URL
	}
	if input.Method != nil {
		if !slices.Contains([]string{"GET", "HEAD", "POST"}, *input.Method) {
			return nil, ErrInvalid
		}
		data["method"] = *input.Method
	}
	for _, bound := range []struct {
		field    string
		value    *int
		min, max int
	}{{"expectedStatus", input.ExpectedStatus, 100, 599}, {"timeoutMs", input.TimeoutMS, 1, 2147483647},
		{"intervalMs", input.IntervalMS, 1, 2147483647}} {
		if bound.value != nil {
			if *bound.value < bound.min || *bound.value > bound.max {
				return nil, ErrInvalid
			}
			data[bound.field] = *bound.value
		}
	}
	if input.GroupName.Set {
		if input.GroupName.Value != nil && len(*input.GroupName.Value) > 255 {
			return nil, ErrInvalid
		}
		data["groupName"] = input.GroupName.Value
	}
	if input.Enabled != nil {
		data["enabled"] = *input.Enabled
	}
	return data, nil
}

func (input IncidentInput) values(create bool) (database.Record, error) {
	data := make(database.Record)
	if create {
		if input.ServiceID == nil || !uuid.Valid(*input.ServiceID) || input.StartedAt == nil ||
			input.Title == nil || input.Status == nil || input.Severity == nil {
			return nil, ErrInvalid
		}
		started, err := time.Parse(time.RFC3339Nano, *input.StartedAt)
		if err != nil {
			return nil, ErrInvalid
		}
		data["serviceId"], data["startedAt"] = *input.ServiceID, started.UTC()
		if input.AutoDetected != nil {
			data["autoDetected"] = *input.AutoDetected
		}
	} else if input.ResolvedAt.Set {
		data["resolvedAt"] = nil
		if input.ResolvedAt.Value != nil {
			resolved, err := time.Parse(time.RFC3339Nano, *input.ResolvedAt.Value)
			if err != nil {
				return nil, ErrInvalid
			}
			data["resolvedAt"] = resolved.UTC()
		}
	}
	if input.Title != nil {
		if strings.TrimSpace(*input.Title) == "" || len(*input.Title) > 500 {
			return nil, ErrInvalid
		}
		data["title"] = *input.Title
	}
	if input.Description.Set {
		data["description"] = input.Description.Value
	}
	if input.Severity != nil {
		if !slices.Contains([]string{"minor", "major", "critical"}, *input.Severity) {
			return nil, ErrInvalid
		}
		data["severity"] = *input.Severity
	}
	if input.Status != nil {
		if !slices.Contains([]string{"investigating", "identified", "monitoring", "resolved"}, *input.Status) {
			return nil, ErrInvalid
		}
		data["status"] = *input.Status
	}
	return data, nil
}

func fields(rows database.Rows, values []any, start, end int) database.Record {
	out := make(database.Record, end-start)
	for index := start; index < end; index++ {
		out[rows.Fields[index].Name] = values[index]
	}
	return out
}

func service(row database.Record) Service {
	return Service{ID: resourcewire.ID(row["id"]), Name: str(row["name"]), URL: str(row["url"]), Method: str(row["method"]),
		ExpectedStatus: integer(row["expectedStatus"]), TimeoutMS: integer(row["timeoutMs"]), IntervalMS: integer(row["intervalMs"]),
		GroupName: resourcewire.OptionalString(row["groupName"]), Enabled: resourcewire.Bool(row["enabled"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func check(row database.Record) Check {
	return Check{ID: resourcewire.ID(row["id"]), ServiceID: resourcewire.ID(row["serviceId"]), Status: str(row["status"]),
		HTTPStatus: optionalInt(row["httpStatus"]), LatencyMS: optionalInt(row["latencyMs"]),
		Error: resourcewire.OptionalString(row["error"]), CheckedAt: resourcewire.Time(row["checkedAt"])}
}

func incident(row database.Record) Incident {
	return Incident{ID: resourcewire.ID(row["id"]), ServiceID: resourcewire.ID(row["serviceId"]), Title: str(row["title"]),
		Description: resourcewire.OptionalString(row["description"]), Severity: str(row["severity"]), Status: str(row["status"]),
		AutoDetected: resourcewire.Bool(row["autoDetected"]), StartedAt: resourcewire.Time(row["startedAt"]),
		ResolvedAt: resourcewire.OptionalTime(row["resolvedAt"]), CreatedAt: resourcewire.Time(row["createdAt"]),
		UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func str(value any) string { text, _ := value.(string); return text }

func float(value any) float64 {
	number, _ := strconv.ParseFloat(str(value), 64)
	return number
}

func integer(value any) int {
	switch number := value.(type) {
	case int64:
		return int(number)
	case int32:
		return int(number)
	default:
		return 0
	}
}

func optionalInt(value any) *int {
	if value == nil {
		return nil
	}
	number := integer(value)
	return &number
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
