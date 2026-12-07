package moderation

import (
	"context"
	"encoding/json"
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
	if _, ok := bond.Get[Classifier](&registry, ClassifierCategory); ok {
		t.Fatal("an absent optional classifier appeared configured")
	}
	if _, err := bond.Require[Provider](&registry, Category); err == nil {
		t.Fatal("required unconfigured reporting provider did not fail")
	}
	if err := bond.Register[Classifier](&registry, ClassifierCategory, testClassifier{"go-classifier"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := bond.Get[Provider](&registry, Category); ok {
		t.Fatal("classifier was mistaken for a full moderation provider")
	}
	if err := bond.Register[Provider](&registry, Category, testReporter{testClassifier{"go-reports"}}); err != nil {
		t.Fatal(err)
	}
	if err := bond.Replace[Provider](&registry, Category, testReporter{testClassifier{"go-replacement"}}); err != nil {
		t.Fatal(err)
	}
	classifier, err := bond.Require[Classifier](&registry, ClassifierCategory)
	if err != nil || classifier.Name() != "go-classifier" {
		t.Fatal("changing the full provider affected the classifier")
	}
	provider, err := bond.Require[Provider](&registry, Category)
	if err != nil || provider.Name() != "go-replacement" {
		t.Fatal("registry did not expose the selected reporting provider")
	}
	report, err := provider.Report(t.Context(), ReportInput{ResourceType: "post", ResourceID: "go-post", ReporterID: "go-member", Reason: "go-example"})
	wire, encodeErr := json.Marshal(report)
	if err != nil || encodeErr != nil || !strings.Contains(string(wire), `"resourceType":"post","resourceId":"go-post","reporterId":"go-member"`) {
		t.Fatal("moderation report fields did not retain the public wire names")
	}
}
