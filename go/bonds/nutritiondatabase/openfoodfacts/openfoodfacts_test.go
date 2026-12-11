package openfoodfacts

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/nutritiondatabase"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const productFixture = `{
	"code":"0123456789012","product_name":" ","product_name_en":"Go Oat Drink","brands":" Go Pantry , Second Brand",
	"image_front_url":"https://example.invalid/go-front.png","image_url":"https://example.invalid/go-side.png",
	"ingredients_text_en":"Go oats and water","serving_size":" 1 cup (240 ml) ","serving_quantity":"240",
	"quantity":"250ml","nutriments":{"energy-kcal_100g":47,"proteins_100g":"0","fat_100g":"2.1","fiber_100g":"invalid",
	"carbohydrates_100g":-1,"sodium_100g":0,"salt_100g":10,"energy-kcal_serving":112.8,"salt_serving":"0.25"}
}`

func TestOpenFoodFactsContractAndRegistry(t *testing.T) {
	const barcode = "0123456789012"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.Header.Get("User-Agent") != "Go nutrition fixture" || r.Header.Get("Accept") != "application/json" {
			t.Error("Open Food Facts did not get its method, identity or requested encoding")
		}
		switch r.URL.Path {
		case "/cgi/search.pl":
			q := r.URL.Query()
			if q.Get("page") != "2" || q.Get("page_size") != "100" || q.Get("search_terms") != "oats & water" ||
				q.Get("json") != "1" || q.Get("fields") != productFields {
				t.Error("search query, pagination or field projection changed")
			}
			_, _ = w.Write([]byte(`{"products":[` + productFixture + `,{"_id":"go-unbranded","product_name":"Go generic","serving_quantity":30}]}`))
		case "/api/v2/product/" + barcode + ".json":
			_, _ = w.Write([]byte(`{"status":1,"product":` + productFixture + `}`))
		case "/api/v2/product/go-missing.json":
			_, _ = w.Write([]byte(`{"status":0}`))
		case "/api/v2/product/0000.json":
			w.WriteHeader(http.StatusNotFound)
		default:
			t.Errorf("unexpected nutrition request %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := New(Config{BaseURL: server.URL + "/", UserAgent: "Go nutrition fixture"})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := nutritiondatabase.GetProvider(registry); !errors.Is(err, nutritiondatabase.ErrUnbonded) {
		t.Fatal("missing registry entry chose a nutrition data source")
	}
	if err := nutritiondatabase.SetProvider(registry, provider); err != nil || !nutritiondatabase.HasProvider(registry) {
		t.Fatal("nutrition registry could not bond provider")
	}
	active, err := nutritiondatabase.GetProvider(registry)
	if err != nil || active != provider {
		t.Fatal("nutrition registry returned an unexpected provider")
	}
	items, err := nutritiondatabase.SearchFood(t.Context(), registry, "oats & water", nutritiondatabase.SearchOptions{Limit: 900, Page: 2})
	if err != nil || len(items) != 2 {
		t.Fatalf("search did not retain product records: %v", err)
	}
	first := items[0]
	if first.ID != barcode || first.Name != "Go Oat Drink" || first.Brand == nil || *first.Brand != "Go Pantry" ||
		first.Barcode == nil || *first.Barcode != barcode || first.Source != "open-food-facts" ||
		first.IngredientsText != "Go oats and water" || first.ImageURL == nil || *first.ImageURL != "https://example.invalid/go-front.png" {
		t.Fatal("normalized product lost metadata or preferred label")
	}
	facts := first.Nutrition
	if facts.ReferenceQuantity != 100 || facts.ReferenceUnit != nutritiondatabase.Millilitres ||
		facts.Sodium == nil || *facts.Sodium != 0 || facts.Protein == nil || *facts.Protein != 0 || facts.Fiber != nil ||
		facts.Fat == nil || *facts.Fat != 2.1 || facts.Carbs != nil || facts.Sugar != nil || facts.Calories == nil || *facts.Calories != 47 {
		t.Fatal("nutrition panel confused missing, zero, and invalid values or units")
	}
	if first.PerServing == nil || first.PerServing.Serving.Quantity != 240 || first.PerServing.Serving.Unit != nutritiondatabase.Millilitres ||
		first.PerServing.Serving.Label != "1 cup (240 ml)" || first.PerServing.Sodium == nil || *first.PerServing.Sodium != 100 {
		t.Fatal("per-serving panel missed declared size or milligram sodium from salt")
	}
	clean := items[1]
	if clean.ID != "go-unbranded" || clean.Brand != nil || clean.Barcode != nil || clean.PerServing != nil ||
		clean.Nutrition.Calories != nil || clean.Nutrition.ReferenceUnit != nutritiondatabase.Grams {
		t.Fatal("generic food incorrectly fabricated nutrition information")
	}
	wire, err := json.Marshal(clean)
	if err != nil || !strings.Contains(string(wire), `"calories":null`) || !strings.Contains(string(wire), `"perServing":null`) {
		t.Fatal("missing label fields were omitted from the public JSON contract")
	}
	for _, lookup := range []func() (*nutritiondatabase.FoodNutrition, error){
		func() (*nutritiondatabase.FoodNutrition, error) {
			return nutritiondatabase.GetFood(t.Context(), registry, barcode)
		},
		func() (*nutritiondatabase.FoodNutrition, error) {
			return nutritiondatabase.GetFoodByBarcode(t.Context(), registry, barcode)
		},
	} {
		if found, err := lookup(); err != nil || found == nil || found.ID != first.ID {
			t.Fatalf("id and barcode did not use the same product lookup: %v", err)
		}
	}
	for _, id := range []nutritiondatabase.FoodID{"go-missing", "0000"} {
		if result, err := active.GetFood(t.Context(), id); err != nil || result != nil {
			t.Fatal("ordinary no-product response did not return nil")
		}
	}
}

func TestOpenFoodFactsRateLimitAndInvalidID(t *testing.T) {
	now := time.Date(2026, time.December, 7, 22, 30, 0, 0, time.UTC)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "go-date") {
			w.Header().Set("Retry-After", now.Add(12*time.Second).Format(http.TimeFormat))
		} else if strings.Contains(r.URL.Path, "go-number") {
			w.Header().Set("Retry-After", "3")
		}
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer server.Close()
	provider, err := New(Config{BaseURL: server.URL, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	for id, seconds := range map[nutritiondatabase.FoodID]int{"go-date": 12, "go-number": 3} {
		_, err := provider.GetFood(t.Context(), id)
		var limited *RateLimitError
		if !errors.As(err, &limited) || !errors.Is(err, ErrRateLimited) || limited.Code != RateLimited ||
			limited.RetryAfterSeconds == nil || *limited.RetryAfterSeconds != seconds {
			t.Fatal("rate-limit header did not yield the normalized retry time")
		}
	}
	_, err = provider.GetFood(t.Context(), "go-missing")
	var limited *RateLimitError
	if !errors.As(err, &limited) || limited.RetryAfterSeconds != nil {
		t.Fatal("missing retry time was invented")
	}
	if _, err := provider.GetFood(t.Context(), "../go"); !errors.Is(err, ErrInput) {
		t.Fatal("product ID accepted path segments")
	}
}

func TestOpenFoodFactsPublicProductLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_OPEN_FOOD_FACTS_PUBLIC") != "1" {
		t.Skip("public lookup is opt-in")
	}
	provider, err := New(Config{BaseURL: DefaultBaseURL,
		UserAgent: "MoleculeGoParity/1.0 (https://github.com/molecule-dev/molecule)", Timeout: 8 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	const barcode = "3017620422003"
	result, err := provider.GetFoodByBarcode(t.Context(), barcode)
	if err != nil || result == nil || result.Barcode == nil || *result.Barcode != barcode || result.Name == "" ||
		result.Nutrition.ReferenceQuantity != 100 || result.Nutrition.Calories == nil {
		t.Fatalf("public product lookup did not return its nutrition label: %v", err)
	}
}
