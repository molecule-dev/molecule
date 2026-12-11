package openfoodfacts

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/nutritiondatabase"
)

type product struct {
	Code            string                     `json:"code"`
	ID              string                     `json:"_id"`
	Name            string                     `json:"product_name"`
	NameInEnglish   string                     `json:"product_name_en"`
	Brands          string                     `json:"brands"`
	FrontImage      string                     `json:"image_front_url"`
	Image           string                     `json:"image_url"`
	Ingredients     string                     `json:"ingredients_text"`
	IngredientsInEN string                     `json:"ingredients_text_en"`
	ServingLabel    string                     `json:"serving_size"`
	ServingQuantity json.RawMessage            `json:"serving_quantity"`
	QuantityUnit    string                     `json:"product_quantity_unit"`
	QuantityText    string                     `json:"quantity"`
	Nutrients       map[string]json.RawMessage `json:"nutriments"`
}

var liquidQuantity = regexp.MustCompile(`(?:^|[^a-z])(?:ml|cl|dl|l|liter|litre)\b`)

func (p product) unit() nutritiondatabase.Unit {
	switch strings.ToLower(strings.TrimSpace(p.QuantityUnit)) {
	case "ml", "cl", "dl", "l", "liter", "litre":
		return nutritiondatabase.Millilitres
	}
	if liquidQuantity.MatchString(strings.ToLower(p.QuantityText)) {
		return nutritiondatabase.Millilitres
	}
	return nutritiondatabase.Grams
}

func finite(value float64) *float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
		return nil
	}
	return &value
}

func number(raw json.RawMessage) *float64 {
	if len(raw) == 0 {
		return nil
	}
	text := string(raw)
	if text[0] == '"' {
		if err := json.Unmarshal(raw, &text); err != nil {
			return nil
		}
	}
	value, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
	if err != nil {
		return nil
	}
	return finite(value)
}

func (p product) nutrition(suffix string, quantity float64, unit nutritiondatabase.Unit) nutritiondatabase.NutritionFacts {
	nutrient := func(name string) *float64 { return number(p.Nutrients[name+"_"+suffix]) }
	var sodium *float64
	if grams := nutrient("sodium"); grams != nil {
		sodium = finite(*grams * 1000)
	} else if salt := nutrient("salt"); salt != nil {
		sodium = finite(*salt / 2.5 * 1000)
	}
	return nutritiondatabase.NutritionFacts{
		ReferenceQuantity: quantity, ReferenceUnit: unit,
		Calories: nutrient("energy-kcal"), Protein: nutrient("proteins"),
		Fat: nutrient("fat"), SaturatedFat: nutrient("saturated-fat"),
		Carbs: nutrient("carbohydrates"), Sugar: nutrient("sugars"),
		Fiber: nutrient("fiber"), Sodium: sodium,
	}
}

func (p product) serving(unit nutritiondatabase.Unit) *nutritiondatabase.PerServing {
	quantity := number(p.ServingQuantity)
	if quantity == nil || *quantity <= 0 || p.Nutrients == nil {
		return nil
	}
	facts := p.nutrition("serving", *quantity, unit)
	if facts.Calories == nil && facts.Protein == nil && facts.Fat == nil && facts.SaturatedFat == nil &&
		facts.Carbs == nil && facts.Sugar == nil && facts.Fiber == nil && facts.Sodium == nil {
		return nil
	}
	return &nutritiondatabase.PerServing{
		NutritionFacts: facts,
		Serving:        nutritiondatabase.ServingSize{Quantity: *quantity, Unit: unit, Label: strings.TrimSpace(p.ServingLabel)},
	}
}

func text(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func (p product) normalize() nutritiondatabase.FoodNutrition {
	unit := p.unit()
	result := nutritiondatabase.FoodNutrition{
		ID: nutritiondatabase.FoodID(text(p.Code, p.ID)), Name: text(p.Name, p.NameInEnglish),
		Nutrition: p.nutrition("100g", 100, unit), PerServing: p.serving(unit),
		IngredientsText: text(p.Ingredients, p.IngredientsInEN), Source: "open-food-facts",
	}
	if p.Code != "" {
		code := nutritiondatabase.Barcode(p.Code)
		result.Barcode = &code
	}
	brand, _, _ := strings.Cut(p.Brands, ",")
	if brand = strings.TrimSpace(brand); brand != "" {
		result.Brand = &brand
	}
	if image := text(p.FrontImage, p.Image); image != "" {
		result.ImageURL = &image
	}
	return result
}
