// Package monitoring defines application-scoped dependency health checks.
package monitoring

import "context"

const Category = "monitoring"

type Status string

const (
	Operational Status = "operational"
	Degraded    Status = "degraded"
	Down        Status = "down"
)

type Result struct {
	Status    Status `json:"status"`
	LatencyMS *int64 `json:"latencyMs,omitempty"`
	Message   string `json:"message,omitempty"`
}

type Check struct {
	Name, Category string
	Run            func(context.Context) (Result, error)
}

type Entry struct {
	Status    Status `json:"status"`
	LatencyMS int64  `json:"latencyMs"`
	Message   string `json:"message,omitempty"`
	Name      string `json:"name"`
	Category  string `json:"category"`
	CheckedAt string `json:"checkedAt"`
}

type Health struct {
	Status    Status           `json:"status"`
	Checks    map[string]Entry `json:"checks"`
	Timestamp string           `json:"timestamp"`
}

type Provider interface {
	Register(Check) error
	Deregister(string) bool
	RunAll(context.Context) (Health, error)
	Latest() (Health, bool)
	Registered() []string
}
