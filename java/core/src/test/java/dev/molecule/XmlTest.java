package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;

class XmlTest {
  @Test
  void publishedXml() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/sitemap.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var data = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var urls = mapper.treeToValue(data.required("urls"), Sitemap.SitemapUrl[].class);
    var rss = mapper.treeToValue(data.required("rss"), Sitemap.RSSFeed.class);
    var atom = mapper.treeToValue(data.required("atom"), Sitemap.AtomFeed.class);
    var out = new ArrayList<String>();
    for (boolean pretty : new boolean[] {true, false}) {
      var p = new XmlSitemap(pretty, rss.link());
      for (var url : urls) p.addUrl(url);
      out.add(p.generate());
      out.add(p.generate());
      out.add(p.generateIndex(List.of(rss.link(), "/")));
      out.add(p.rss(rss));
      out.add(p.atom(atom));
    }
    String title = rss.title();
    out.add(XmlSitemap.escapeXml(title));
    out.add(XmlSitemap.xmlElement("el", title, Map.of("a", title)));
    out.add(XmlSitemap.xmlSelfClosing("link", Map.of("a", title)));
    out.add(XmlSitemap.toISODate(Instant.parse((String) atom.updated())));
    out.add(XmlSitemap.toRFC822(atom.updated()));
    out.add(XmlSitemap.joinLines(List.of("a", "", "b"), " ", 3));
    assertEquals(data.required("out"), mapper.valueToTree(out));
  }
}
