// Package moderation separates provider classification from user report storage.
package moderation

import (
	"context"
	"errors"
	"strings"
)

const (
	Category           = "content-moderation"
	ClassifierCategory = "content-classifier"
)

var (
	ErrInput      = errors.New("moderation: invalid content or options")
	ErrMissingKey = errors.New("moderation: provider credentials are required")
	ErrUpstream   = errors.New("moderation: upstream classification failed")
)

type Options struct {
	Categories []string
	Threshold  *float64
	Context    string
}

type ImageOptions struct {
	Options
	MIMEType string
}

type Config struct {
	Threshold         *float64
	DefaultCategories []string
	IncludeReasoning  bool
}

type CategoryResult struct {
	Category string  `json:"category"`
	Flagged  bool    `json:"flagged"`
	Score    float64 `json:"score"`
}

type Result struct {
	Flagged    bool             `json:"flagged"`
	Categories []CategoryResult `json:"categories"`
	Reasoning  string           `json:"reasoning,omitempty"`
}

type Classifier interface {
	Name() string
	Check(context.Context, string, Options) (Result, error)
	CheckImage(context.Context, []byte, ImageOptions) (Result, error)
}

type ReportStatus string

type ResolutionAction string

const (
	Pending   ReportStatus = "pending"
	Reviewing ReportStatus = "reviewing"
	Resolved  ReportStatus = "resolved"
	Dismissed ReportStatus = "dismissed"

	Approve ResolutionAction = "approve"
	Reject  ResolutionAction = "reject"
	Dismiss ResolutionAction = "dismiss"
)

type ReportInput struct {
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	ReporterID   string `json:"reporterId"`
	Reason       string `json:"reason"`
}

type Report struct {
	ID string `json:"id"`
	ReportInput
	Status     ReportStatus `json:"status"`
	Resolution string       `json:"resolution,omitempty"`
	ResolvedBy string       `json:"resolvedBy,omitempty"`
	CreatedAt  string       `json:"createdAt"`
	UpdatedAt  string       `json:"updatedAt"`
}

type Resolution struct {
	Action     ResolutionAction `json:"action"`
	Reason     string           `json:"reason,omitempty"`
	ResolvedBy string           `json:"resolvedBy"`
}

type Pagination struct{ Limit, Offset int }

type ReportQuery struct {
	Pagination
	Status       ReportStatus
	ResourceType string
}

type Page[T any] struct {
	Data   []T   `json:"data"`
	Total  int64 `json:"total"`
	Limit  int   `json:"limit"`
	Offset int   `json:"offset"`
}

type Provider interface {
	Classifier
	Report(context.Context, ReportInput) (Report, error)
	GetReports(context.Context, ReportQuery) (Page[Report], error)
	ResolveReport(context.Context, string, Resolution) error
}

func ValidScore(score float64) bool { return score >= 0 && score <= 1 }

func (options Options) Validate() error {
	if len(options.Categories) > 128 || options.Threshold != nil && !ValidScore(*options.Threshold) {
		return ErrInput
	}
	for _, category := range options.Categories {
		if strings.TrimSpace(category) == "" || len(category) > 128 {
			return ErrInput
		}
	}
	return nil
}

func ImageMIME(mime string) (string, error) {
	if mime == "" {
		return "image/jpeg", nil
	}
	switch mime {
	case "image/jpeg", "image/png", "image/webp", "image/gif":
		return mime, nil
	default:
		return "", ErrInput
	}
}
