package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-nutrition-database. */
public final class NutritionDatabase extends RequiredBond<NutritionDatabase.Provider> {
  public record ServingFacts(
      Double referenceQuantity,
      String referenceUnit,
      Double calories,
      Double protein,
      Double fat,
      Double saturatedFat,
      Double carbs,
      Double sugar,
      Double fiber,
      Double sodium,
      ServingSize serving) {}

  public record NutritionFacts(
      Double referenceQuantity,
      String referenceUnit,
      Double calories,
      Double protein,
      Double fat,
      Double saturatedFat,
      Double carbs,
      Double sugar,
      Double fiber,
      Double sodium) {}

  public record ServingSize(Double quantity, String unit, String label) {}

  public record FoodNutrition(
      String id,
      String name,
      String brand,
      String barcode,
      NutritionFacts nutrition,
      ServingFacts perServing,
      String imageUrl,
      String ingredientsText,
      String source) {}

  public record SearchFoodOptions(Double limit, Double page) {}

  public interface Provider {
    List<FoodNutrition> searchFood(String query, SearchFoodOptions options);

    FoodNutrition getFoodByBarcode(String barcode);

    FoodNutrition getFood(String id);
  }

  public NutritionDatabase(BondRegistry registry) {
    super(
        registry,
        "nutrition-database",
        Provider.class,
        "Nutrition-database provider not configured. Bond one first using bond('nutrition-database', provider).",
        true);
  }

  public List<FoodNutrition> searchFood(String query, SearchFoodOptions options) {
    return getProvider().searchFood(query, options);
  }

  public FoodNutrition getFoodByBarcode(String barcode) {
    return getProvider().getFoodByBarcode(barcode);
  }

  public FoodNutrition getFood(String id) {
    return getProvider().getFood(id);
  }
}
