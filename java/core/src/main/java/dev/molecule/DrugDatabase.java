package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-drug-database. */
public final class DrugDatabase extends RequiredBond<DrugDatabase.Provider> {
  public record DrugMatch(
      String id, String name, String genericName, String brandName, String source) {}

  public record DrugIngredient(String id, String name, String strength) {}

  public record DrugDetail(
      String id,
      String name,
      String genericName,
      String brandName,
      List<String> dosageForms,
      List<DrugIngredient> ingredients,
      String source) {}

  public record DrugInteraction(
      List<String> drugIds, String severity, String description, List<String> sources) {}

  public interface Provider {
    List<DrugMatch> searchDrug(String query);

    DrugDetail getDrug(String id);

    List<DrugInteraction> checkInteractions(List<String> drugIds);

    List<String> getNDCs(String drugId);
  }

  public DrugDatabase(BondRegistry registry) {
    super(
        registry,
        "drug-database",
        Provider.class,
        "Drug-database provider not configured. Bond one first using bond('drug-database', provider).",
        true);
  }

  public List<DrugMatch> searchDrug(String query) {
    return getProvider().searchDrug(query);
  }

  public DrugDetail getDrug(String id) {
    return getProvider().getDrug(id);
  }

  public List<DrugInteraction> checkInteractions(List<String> drugIds) {
    return getProvider().checkInteractions(drugIds);
  }

  public List<String> getNDCs(String drugId) {
    return getProvider().getNDCs(drugId);
  }
}
