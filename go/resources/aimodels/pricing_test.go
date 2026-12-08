package aimodels_test

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/resources/aimodels"
)

func TestModelCatalogRetainsHistoricalDefinitionsAndResolvesSelection(t *testing.T) {
	catalog, err := aimodels.DefaultIndex()
	if err != nil {
		t.Fatal(err)
	}
	ids := catalog.ModelIDs()
	historical, found := catalog.GetModel("grok-code-fast-1")
	if !found || historical.Selectable() || slices.Contains(ids, historical.ID) {
		t.Fatal("retired models should be available for billing and excluded from selection")
	}
	if id, found := catalog.ResolveSelectableID("qwen3.7-max"); !found || id != "qwen4-max" {
		t.Fatalf("outdated persisted model did not resolve to its selectable successor: %q", id)
	}
	if _, found := catalog.ResolveSelectableID(historical.ID); found {
		t.Fatal("retired model without a successor remained selectable")
	}
	historicalOpenAI := catalog.ModelsByProvider("openai")
	available, err := catalog.Available([]string{"openai"}, time.Now())
	if err != nil || len(available) == 0 || len(available) >= len(historicalOpenAI) {
		t.Fatalf("provider listing did not exclude superseded models: %v", err)
	}
	empty, err := catalog.Available(nil, time.Now())
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatal("no providers must produce a present empty catalog")
	}
	cycle, err := aimodels.NewIndex([]json.RawMessage{
		json.RawMessage(`{"id":"go-a","provider":"go-provider","supersededBy":"go-b"}`),
		json.RawMessage(`{"id":"go-b","provider":"go-provider","supersededBy":"go-a"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, found := cycle.ResolveSelectableID("go-a"); found {
		t.Fatal("supersession cycle yielded an available model")
	}
}

func TestModelCatalogEffectivePricingAndPeakWindows(t *testing.T) {
	raw := json.RawMessage(`{
		"id":"go-banded","provider":"go-provider","regions":["native","us"],"futureCapability":{"preserve":true},
		"inputPricePerMTok":2,"outputPricePerMTok":6,"cacheReadPricePerMTok":0.2,"cacheWritePricePerMTok":2.5,
		"regionPricing":{"us":{"inputPricePerMTok":7,"outputPricePerMTok":8,"cacheWritePricePerMTok":0}},
		"peakPricing":{"multiplier":2,"windows":[{"startMinuteUtc":1380,"endMinuteUtc":120,"daysOfWeekUtc":[5]}],"excludedDatesUtc":["2025-02-07"]},
		"longContextPricing":{"aboveInputTokens":100,"inputPricePerMTok":4,"outputPricePerMTok":8,"cacheReadPricePerMTok":0.4,"cacheWritePricePerMTok":5},
		"scheduledPricing":{"effectiveFrom":"2025-02-01T00:00:00Z","inputPricePerMTok":3,"outputPricePerMTok":7,"cacheReadPricePerMTok":0.3,"cacheWritePricePerMTok":3.5,
			"longContextPricing":{"aboveInputTokens":100,"inputPricePerMTok":5,"outputPricePerMTok":9,"cacheReadPricePerMTok":0.5,"cacheWritePricePerMTok":6}}
	}`)
	index, err := aimodels.NewIndex([]json.RawMessage{raw})
	if err != nil {
		t.Fatal(err)
	}
	model, found := index.GetModel("go-banded")
	if !found {
		t.Fatal("fixture missing from typed lookup")
	}
	originalDefinition, found := index.RawModel(model.ID)
	if !found || !strings.Contains(string(originalDefinition), "futureCapability") {
		t.Fatal("raw pricing lookup lost capability metadata")
	}
	effective := time.Date(2025, 2, 1, 0, 0, 0, 0, time.UTC)
	before := effective.Add(-time.Millisecond)
	for _, check := range []struct {
		at    time.Time
		input float64
		long  float64
	}{
		{before, 2, 4},
		{effective, 3, 5},
	} {
		if got := model.RegionRates("unsupported", check.at, 100); got.InputPrice != check.input {
			t.Fatalf("base pricing at %v: %+v", check.at, got)
		}
		if got := model.RegionRates("native", check.at, 101); got.InputPrice != check.long {
			t.Fatalf("long-context pricing at %v: %+v", check.at, got)
		}
		output, err := index.Available([]string{"go-provider"}, check.at)
		if err != nil || len(output) != 1 || strings.Contains(string(output[0]), "scheduledPricing") ||
			!strings.Contains(string(output[0]), `"futureCapability":{"preserve":true}`) {
			t.Fatalf("wire catalog removed a public capability or exposed a pricing schedule: %v", err)
		}
		if projected, err := aimodels.WithEffectivePricing(originalDefinition, check.at); err != nil || string(projected) != string(output[0]) {
			t.Fatalf("direct effective pricing differed from the catalog listing: %v", err)
		}
		var projection aimodels.Model
		if err := json.Unmarshal(output[0], &projection); err != nil || projection.InputPrice != check.input ||
			projection.LongContext == nil || projection.LongContext.InputPrice != check.long || projection.Peak == nil {
			t.Fatalf("wire pricing projection at %v: %+v %v", check.at, projection, err)
		}
	}
	override := model.RegionRates("us", effective, 10000)
	if override.InputPrice != 7 || override.OutputPrice != 8 || override.CacheReadPrice != 7 || override.CacheWritePrice != 0 {
		t.Fatalf("region override was replaced by native pricing or missed cache defaults: %+v", override)
	}
	tail := effective.Add(30 * time.Minute)
	holiday := tail.AddDate(0, 0, 7)
	if model.PriceMultiplierAt(tail, "native") != 2 || model.PriceMultiplierAt(tail, "us") != 1 ||
		model.PriceMultiplierAt(holiday, "native") != 1 || model.PriceMultiplierAt(tail.Add(90*time.Minute), "native") != 1 {
		t.Fatal("wrapping price windows, region override, holiday, or half-open boundary did not match TypeScript")
	}
	copy, _ := index.GetModel(model.ID)
	copy.Regions[0] = "go-modified"
	copy.Peak.Windows[0].Days[0] = 3
	original, _ := index.GetModel(model.ID)
	if original.EffectiveRegion("") != "native" || original.PriceMultiplierAt(tail, "native") != 2 {
		t.Fatal("external code mutated the shared catalog")
	}
	original.Scheduled.EffectiveFrom = "unparseable"
	if got := original.EffectiveBaseRates(effective); got.InputPrice != 2 {
		t.Fatal("invalid scheduled timestamp moved the effective rate")
	}
}
