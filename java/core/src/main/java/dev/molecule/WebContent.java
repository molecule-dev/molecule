package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-web-content. */
public final class WebContent extends RequiredBond<WebContent.Provider> {
  public record WebContentSource(String url, String html, String baseUrl) {}

  public record WebContentOptions(
      String mode, String format, Boolean includeLinks, Double settleMs) {}

  public record WebContentLink(String url, String text) {}

  public record WebContentResult(
      String url,
      String finalUrl,
      Double statusCode,
      String contentType,
      String title,
      String description,
      String content,
      String format,
      List<WebContentLink> links,
      Boolean truncated,
      Double bytes) {}

  public interface Provider {
    WebContentResult fetch(WebContentSource source, WebContentOptions options);

    WebContentResult extract(WebContentSource source, WebContentOptions options);
  }

  public WebContent(BondRegistry registry) {
    super(
        registry,
        "web-content",
        Provider.class,
        "Web content provider not configured. Call setProvider() first.",
        true);
  }

  public WebContentResult fetchContent(WebContentSource source, WebContentOptions options) {
    return getProvider().fetch(source, options);
  }

  public WebContentResult extractContent(WebContentSource source, WebContentOptions options) {
    return getProvider().extract(source, options);
  }
}
