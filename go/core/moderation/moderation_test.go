package moderation

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type testClassifier struct{ name string }

func (c testClassifier) Name() string { return c.name }
func (testClassifier) Check(context.Context, string, Options) (Result, error) {
	return Result{Categories: []CategoryResult{}}, nil
}
func (testClassifier) CheckImage(context.Context, []byte, ImageOptions) (Result, error) {
	return Result{Categories: []CategoryResult{}}, nil
}

type testReporter struct{ testClassifier }

func (testReporter) Report(_ context.Context, input ReportInput) (Report, error) {
	return Report{ID: "go-report", ReportInput: input, Status: Pending, CreatedAt: "2026-12-07T12:00:00.000Z", UpdatedAt: "2026-12-07T12:00:00.000Z"}, nil
}
func (testReporter) GetReports(context.Context, ReportQuery) (Page[Report], error) {
	return Page[Report]{Data: []Report{}, Limit: 20}, nil
}
func (testReporter) ResolveReport(context.Context, string, Resolution) error { return nil }

func TestClassifierAndReportBondsAreIndependent(t *testing.T) {
	var registry bond.Registry
	if HasClassifier(&registry) || HasProvider(&registry) {
		t.Fatal("an absent optional classifier appeared configured")
	}
	if _, err := RequireProvider(&registry); err == nil || errors.Unwrap(err) == nil || !strings.Contains(err.Error(), "Content moderation provider not configured") {
		t.Fatal("required unconfigured reporting provider did not fail")
	}
	if _, err := RequireClassifier(&registry); err == nil || errors.Unwrap(err) == nil || !strings.Contains(err.Error(), "Content classifier not configured") {
		t.Fatal("required unconfigured classifier did not fail")
	}
	if err := SetClassifier(&registry, testClassifier{"go-classifier"}); err != nil || !HasClassifier(&registry) {
		t.Fatal(err)
	}
	if _, ok := GetProvider(&registry); ok {
		t.Fatal("classifier was mistaken for a full moderation provider")
	}
	if err := SetProvider(&registry, testReporter{testClassifier{"go-reports"}}); err != nil || !HasProvider(&registry) {
		t.Fatal(err)
	}
	if err := SetProvider(&registry, testReporter{testClassifier{"go-replacement"}}); err != nil {
		t.Fatal(err)
	}
	classifier, err := RequireClassifier(&registry)
	if err != nil || classifier.Name() != "go-classifier" {
		t.Fatal("changing the full provider affected the classifier")
	}
	provider, err := RequireProvider(&registry)
	if err != nil || provider.Name() != "go-replacement" {
		t.Fatal("registry did not expose the selected reporting provider")
	}
	report, err := provider.Report(t.Context(), ReportInput{ResourceType: "post", ResourceID: "go-post", ReporterID: "go-member", Reason: "go-example"})
	wire, encodeErr := json.Marshal(report)
	if err != nil || encodeErr != nil || !strings.Contains(string(wire), `"resourceType":"post","resourceId":"go-post","reporterId":"go-member"`) {
		t.Fatal("moderation report fields did not retain the public wire names")
	}
}
