// Package audit defines append-only audit trail records and their reader API.
package audit

import (
	"context"
	"encoding/json"
	"time"
)

const Category = "audit"

type Entry struct {
	Actor      string                     `json:"actor"`
	Action     string                     `json:"action"`
	Resource   string                     `json:"resource"`
	ResourceID *string                    `json:"resourceId,omitempty"`
	Details    map[string]json.RawMessage `json:"details,omitempty"`
	IP         *string                    `json:"ip,omitempty"`
	UserAgent  *string                    `json:"userAgent,omitempty"`
}

type Record struct {
	ID string `json:"id"`
	Entry
	Timestamp time.Time `json:"timestamp"`
}

type Query struct {
	Actor, Action, Resource, ResourceID string
	StartDate, EndDate                  time.Time
	Page, PerPage                       int
}

type Page struct {
	Data       []Record `json:"data"`
	Total      int64    `json:"total"`
	Page       int      `json:"page"`
	PerPage    int      `json:"perPage"`
	TotalPages int64    `json:"totalPages"`
}

type Format string

const (
	CSV  Format = "csv"
	JSON Format = "json"
)

type Provider interface {
	Log(context.Context, Entry) error
	Query(context.Context, Query) (Page, error)
	Export(context.Context, Query, Format) ([]byte, error)
}
