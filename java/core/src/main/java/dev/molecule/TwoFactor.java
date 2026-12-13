package dev.molecule;

import java.io.IOException;
import java.util.List;

public final class TwoFactor extends RequiredBond<TwoFactor.Provider> {
  public record UrlParams(String username, String service, String secret) {
    @Override
    public String toString() {
      return "UrlParams[redacted]";
    }
  }

  public record Urls(String keyUrl, String QRImageUrl) {
    @Override
    public String toString() {
      return "Urls[redacted]";
    }
  }

  public record VerifyParams(
      String secret, String token, Long afterTimeStep, List<Integer> epochTolerance) {
    @Override
    public String toString() {
      return "VerifyParams[redacted]";
    }
  }

  public record Result(boolean valid, Long timeStep, String reason) {}

  public interface Provider {
    String generateSecret();

    Urls getUrls(UrlParams params) throws IOException;

    Result verify(VerifyParams params) throws IOException;
  }

  public TwoFactor(BondRegistry registry) {
    super(registry, "two-factor", Provider.class);
  }

  public String generateSecret() {
    return getProvider().generateSecret();
  }

  public Urls getUrls(UrlParams params) throws IOException {
    return getProvider().getUrls(params);
  }

  public Result verify(VerifyParams params) throws IOException {
    return getProvider().verify(params);
  }
}
