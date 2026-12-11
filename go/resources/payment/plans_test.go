package payment

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func TestPlanCatalog(t *testing.T) {
	active := true
	first := payments.Plan{Key: "go-plan", Platform: "stripe", ProductID: "go-product", PriceIDs: []string{"go-price"},
		Alias: "yearly", Period: "year", AutoRenews: &active, Capabilities: map[string]bool{"premium": true}}
	c, err := NewCatalog(first)
	if err != nil {
		t.Fatal(err)
	}
	first.PriceIDs[0], first.Capabilities["premium"], *first.AutoRenews = "go-tampered", false, false
	if free := c.Default(); free.Title != "Free" || free.Capabilities["premium"] || len(c.All()) != 2 {
		t.Fatal("the catalog did not offer the free default and explicit plans")
	}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			value, ok := c.FindByIdentifier("stripe", "go-price")
			if !ok || value.Key != "go-plan" || !value.Capabilities["premium"] || !*value.AutoRenews {
				t.Error("external plan mutations leaked into the catalog")
				return
			}
			value.PriceIDs[0], value.Capabilities["premium"], *value.AutoRenews = "go-tampered", false, false
		})
	}
	wg.Wait()
	if err := c.Register(payments.Plan{Key: "go-ambiguous", Platform: "stripe", PriceIDs: []string{"go-price"}}); err == nil {
		t.Fatal("an ambiguous provider price could be registered")
	}
	if plan, ok := c.FindByIdentifier("stripe", "go-price"); !ok || plan.Key != "go-plan" || len(c.All()) != 2 {
		t.Fatal("failed registration mutated the published catalog")
	}
	date := time.Date(2024, 2, 29, 0, 0, 0, 0, time.UTC)
	if span := PeriodTime("year", date); span != (366*24*time.Hour).Milliseconds() || PeriodTime("month", date) != (span+6)/12 || PeriodTime("", date) != 0 {
		t.Fatal("billing period differs from the original calendar calculation")
	}
}

func TestPublishedDefaultPlan(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_PAYMENT_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript payment resource")
	}
	catalog, err := NewCatalog()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", `
import {planService} from '@molecule/api-resource-payment';
process.stdout.write(JSON.stringify(planService.getDefaultPlan()));`)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var published map[string]any
	if err != nil || json.Unmarshal(output, &published) != nil || published == nil {
		t.Fatal("could not read the published default plan")
	}
	encoded, err := json.Marshal(catalog.Default())
	var actual map[string]any
	if err != nil || json.Unmarshal(encoded, &actual) != nil || !reflect.DeepEqual(actual, published) {
		t.Fatalf("default plan wire fields differ: Go %v, published %v", actual, published)
	}
}
