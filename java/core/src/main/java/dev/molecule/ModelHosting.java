package dev.molecule;

import java.io.IOException;
import java.util.*;
import java.util.function.Consumer;
import java.util.regex.Pattern;

public final class ModelHosting {
  public static final Pattern ENDPOINT_NAME_RE = Pattern.compile("^[a-z][a-z0-9-]{0,48}[a-z0-9]$");

  public record Accelerator(String kind, Double minVramGb, String model) {}

  public record Scaling(
      double minInstances, double maxInstances, double idleTimeoutSeconds, Integer concurrency) {}

  public record Spec(
      String name,
      String image,
      double port,
      String healthPath,
      List<String> command,
      Map<String, String> env,
      Map<String, String> secretEnv,
      Accelerator accelerator,
      Double cpu,
      Double memoryMb,
      String region,
      Scaling scaling,
      String access,
      Boolean serverEnforcesAuth) {
    @Override
    public String toString() {
      return "Spec[name=" + name + ",port=" + port + ",region=" + region + "]";
    }
  }

  public record Capabilities(
      List<String> accelerators,
      List<String> regions,
      boolean scaleToZero,
      List<Integer> idleTimeoutRange,
      boolean platformAuth,
      String coldStartHint) {}

  public record Endpoint(
      String id,
      String name,
      String provider,
      String url,
      String status,
      String region,
      Accelerator accelerator,
      Scaling scaling,
      String createdAt,
      String error) {}

  public record Options(Consumer<String> log, Long timeoutMs) {}

  public record Load(double requestsPerDay, double busyMsPerRequest) {}

  public record Basis(
      String item, double unitPrice, String unit, String source, String verifiedAt) {}

  public record Estimate(String currency, double monthly, List<Basis> basis) {}

  public interface Provider {
    String name();

    Capabilities capabilities();

    Endpoint deploy(Spec spec, Options options) throws IOException;

    Optional<Endpoint> get(String id) throws IOException;

    List<Endpoint> list() throws IOException;

    Endpoint scale(String id, Scaling scaling) throws IOException;

    void remove(String id) throws IOException;

    Map<String, String> authHeaders(String id) throws IOException;

    default Optional<Estimate> estimate(Spec spec, Load load) throws IOException {
      return Optional.empty();
    }
  }

  private final NamedProviders<Provider> providers;

  public ModelHosting(BondRegistry registry) {
    providers =
        new NamedProviders<>(registry, NamedProviders.Category.MODEL_HOSTING, Provider.class);
  }

  public void setProvider(Provider value) {
    providers.setProvider(value);
  }

  public void setProvider(String name, Provider value) {
    providers.setProvider(name, value);
  }

  public Optional<Provider> getProvider() {
    return providers.getProvider();
  }

  public Optional<Provider> getProviderByName(String name) {
    return providers.getProviderByName(name);
  }

  public Map<String, Provider> getAllProviders() {
    return providers.getAllProviders();
  }

  public boolean hasProvider() {
    return providers.hasProvider();
  }

  public boolean hasProvider(String name) {
    return providers.hasProvider(name);
  }

  public Provider requireProvider() {
    return providers.requireProvider();
  }

  private static boolean integer(double value) {
    return Double.isFinite(value) && Math.rint(value) == value;
  }

  public static void assertDeployable(Spec spec, Capabilities capabilities, String providerName) {
    var prefix = "model-hosting (" + providerName + "): ";
    if (!ENDPOINT_NAME_RE.matcher(spec.name).matches())
      throw new IllegalArgumentException(
          prefix
              + "name \""
              + spec.name
              + "\" must be 2–50 lowercase letters, digits or \"-\", starting with a letter");
    if (spec.image == null || spec.image.isBlank())
      throw new IllegalArgumentException(prefix + "image is required");
    if (!integer(spec.port) || spec.port < 1 || spec.port > 65535)
      throw new IllegalArgumentException(
          prefix + "port " + WorkflowCondition.string(spec.port) + " is not a valid port");
    if (spec.healthPath == null || !spec.healthPath.startsWith("/"))
      throw new IllegalArgumentException(prefix + "healthPath must start with \"/\"");
    var scale = spec.scaling;
    if (!integer(scale.minInstances) || scale.minInstances < 0)
      throw new IllegalArgumentException(prefix + "scaling.minInstances must be ≥ 0");
    if (!integer(scale.maxInstances) || scale.maxInstances < Math.max(1, scale.minInstances))
      throw new IllegalArgumentException(
          prefix + "scaling.maxInstances must be ≥ 1 and ≥ minInstances");
    if (scale.minInstances == 0 && !capabilities.scaleToZero)
      throw new IllegalArgumentException(
          prefix + "this provider cannot scale to zero — set scaling.minInstances ≥ 1");
    int lo = capabilities.idleTimeoutRange.getFirst(), hi = capabilities.idleTimeoutRange.getLast();
    if (scale.idleTimeoutSeconds < lo || scale.idleTimeoutSeconds > hi)
      throw new IllegalArgumentException(
          prefix + "scaling.idleTimeoutSeconds must be between " + lo + " and " + hi + " here");
    if ("cpu".equals(spec.accelerator.kind) && !capabilities.accelerators.contains("cpu"))
      throw new IllegalArgumentException(
          prefix + "this provider has no CPU-only instances — ask for a GPU");
    if ("gpu".equals(spec.accelerator.kind)) {
      if (spec.accelerator.minVramGb == null || !(spec.accelerator.minVramGb > 0))
        throw new IllegalArgumentException(prefix + "accelerator.minVramGb must be > 0");
      if (capabilities.accelerators.stream().allMatch("cpu"::equals))
        throw new IllegalArgumentException(prefix + "this provider has no GPUs");
    }
    if ("private".equals(spec.access)
        && !capabilities.platformAuth
        && !Boolean.TRUE.equals(spec.serverEnforcesAuth))
      throw new IllegalArgumentException(
          prefix
              + "access \"private\" needs serverEnforcesAuth: true here — this provider has no endpoint auth of its own, so the model server must check a key you pass in secretEnv");
  }
}
