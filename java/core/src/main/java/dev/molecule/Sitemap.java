package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-sitemap. */
public final class Sitemap extends RequiredBond<Sitemap.Provider> {
  public record SitemapUrl(
      String loc,
      Object lastmod,
      String changefreq,
      Double priority,
      List<SitemapAlternate> alternates,
      List<SitemapImage> images) {}

  public record SitemapAlternate(String hreflang, String href) {}

  public record SitemapImage(String loc, String caption, String title) {}

  public record RSSFeed(
      String title, String description, String link, String language, List<RSSItem> items) {}

  public record RSSItem(
      String title,
      String description,
      String link,
      Object pubDate,
      String guid,
      String author,
      List<String> categories) {}

  public record AtomFeed(
      String title,
      String subtitle,
      String link,
      String id,
      Object updated,
      AtomAuthor author,
      List<AtomEntry> entries) {}

  public record AtomAuthor(String name, String email, String uri) {}

  public record AtomEntry(
      String title,
      String link,
      String id,
      Object updated,
      String summary,
      String content,
      AtomAuthor author,
      List<String> categories) {}

  public record SitemapConfig(String baseUrl, Boolean pretty) {}

  public interface Provider {
    void addUrl(SitemapUrl url);

    String generate();

    String generateIndex(List<String> sitemaps);

    String rss(RSSFeed feed);

    String atom(AtomFeed feed);
  }

  public Sitemap(BondRegistry registry) {
    super(
        registry,
        "sitemap",
        Provider.class,
        "Sitemap provider not configured. Bond one first using bond('sitemap', provider).",
        true);
  }

  public void addUrl(SitemapUrl url) {
    getProvider().addUrl(url);
  }

  public String generate() {
    return getProvider().generate();
  }

  public String generateIndex(List<String> sitemaps) {
    return getProvider().generateIndex(sitemaps);
  }

  public String rss(RSSFeed feed) {
    return getProvider().rss(feed);
  }

  public String atom(AtomFeed feed) {
    return getProvider().atom(feed);
  }
}
