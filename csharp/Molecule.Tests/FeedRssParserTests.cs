using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class FeedRssParserTests
{
  private static readonly JsonSerializerOptions CamelOpts = new()
  {
    PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
  };

  [Fact]
  public async Task AllFourFeedFormatsAndSanitizationMatchPublishedParser()
  {
    const string rss = """
      <?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
        <channel>
          <title>Tech Dispatch</title>
          <link>https://dispatch.example.com</link>
          <description>Daily systems notes</description>
          <language>en-us</language>
          <lastBuildDate>Tue, 28 Apr 2026 15:00:00 GMT</lastBuildDate>
          <managingEditor>editor@example.com</managingEditor>
          <copyright>2026 Dispatch</copyright>
          <atom:link href="https://dispatch.example.com/feed.xml" rel="self" type="application/rss+xml"/>
          <image><url>https://dispatch.example.com/logo.png</url><title>Tech Dispatch</title><link>https://dispatch.example.com</link></image>
          <item>
            <title>Episode 1</title>
            <link>https://dispatch.example.com/ep1</link>
            <guid>ep-1</guid>
            <pubDate>Mon, 27 Apr 2026 10:00:00 GMT</pubDate>
            <dc:creator>Ada</dc:creator>
            <category>systems</category>
            <itunes:category text="Technology"/>
            <description><![CDATA[<p onclick="evil()">Summary</p><script>alert(1)</script>]]></description>
            <content:encoded><![CDATA[<a href="javascript:alert(2)">Body</a><style>body{}</style>]]></content:encoded>
            <itunes:duration>01:02:03</itunes:duration>
            <enclosure url="https://cdn.example.com/ep1.mp3" length="9001" type="audio/mpeg"/>
          </item>
          <item>
            <title>No Guid Item</title>
            <pubDate>Sun, 26 Apr 2026 08:00:00 GMT</pubDate>
          </item>
        </channel>
      </rss>
      """;

    const string atom = """
      <?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en">
        <id>https://atom.example.com/feed</id>
        <title>Atom Feed</title>
        <subtitle>Sub</subtitle>
        <updated>2026-04-28T15:00:00Z</updated>
        <link rel="alternate" href="https://atom.example.com"/>
        <link rel="self" href="https://atom.example.com/feed.atom"/>
        <author><name>Grace</name><email>grace@example.com</email></author>
        <rights>2026 Atom</rights>
        <logo>https://atom.example.com/logo.png</logo>
        <entry>
          <id>urn:entry:1</id>
          <title>Atom Entry</title>
          <link rel="alternate" href="https://atom.example.com/1"/>
          <link rel="enclosure" href="https://atom.example.com/1.mp3" type="audio/mpeg" length="1234" title="Audio"/>
          <published>2026-04-27T10:00:00Z</published>
          <updated>2026-04-28T11:00:00Z</updated>
          <author><name>Grace</name></author>
          <category term="news"/>
          <summary type="html"><![CDATA[<p>Hi</p><script>x()</script>]]></summary>
          <content type="html"><![CDATA[<p>Full</p>]]></content>
        </entry>
      </feed>
      """;

    const string rdf = """
      <?xml version="1.0" encoding="UTF-8"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>RDF Site</title>
          <link>https://rdf.example.com</link>
          <description>Classic RDF</description>
          <dc:language>en</dc:language>
          <dc:date>2026-04-28T15:00:00Z</dc:date>
          <dc:creator>Tim</dc:creator>
          <dc:rights>CC-BY</dc:rights>
        </channel>
        <item>
          <title>RDF Post</title>
          <link>https://rdf.example.com/post-1</link>
          <dc:date>2026-04-27T09:00:00Z</dc:date>
          <dc:creator>Tim</dc:creator>
          <dc:subject>web</dc:subject>
          <category>semantic</category>
          <description>RDF summary</description>
          <content:encoded><![CDATA[<p>RDF content</p>]]></content:encoded>
        </item>
      </rdf:RDF>
      """;

    const string jsonFeed = """
      {
        "version": "https://jsonfeed.org/version/1.1",
        "title": "JSON Feed",
        "home_page_url": "https://json.example.com",
        "feed_url": "https://json.example.com/feed.json",
        "description": "JSON posts",
        "language": "en",
        "authors": [{ "name": "Linus" }],
        "icon": "https://json.example.com/icon.png",
        "items": [
          {
            "id": "jf-1",
            "title": "First JSON Post",
            "url": "https://json.example.com/1",
            "summary": "<b>Sum</b><script>bad()</script>",
            "content_html": "<p>Body</p>",
            "date_published": "2026-04-27T10:00:00Z",
            "date_modified": "2026-04-28T10:00:00Z",
            "authors": [{ "name": "Linus" }],
            "tags": ["json", "feed"],
            "attachments": [
              { "url": "https://json.example.com/a.mp3", "mime_type": "audio/mpeg", "size_in_bytes": 555, "title": "Clip", "duration_in_seconds": 90 }
            ]
          }
        ]
      }
      """;

    const string dirtyHtml = "<div onclick=\"boom()\">ok</div><script>x()</script><style>a{}</style><a href=\"javascript:void(0)\">link</a>";

    var expected = (await Published.RunJson("feed-rss-parser.mjs", JsonSerializer.Serialize(new
    {
      rss,
      atom,
      rdf,
      jsonFeed,
      dirtyHtml
    }))).AsObject();

    AssertJsonEqual(expected["rss"]!, FeedRssParser.ParseFeed(rss));
    AssertJsonEqual(expected["rssUnsanitized"]!, FeedRssParser.ParseFeed(rss, new(SanitizeHtml: false)));
    AssertJsonEqual(expected["atom"]!, FeedRssParser.ParseFeed(atom));
    AssertJsonEqual(expected["rdf"]!, FeedRssParser.ParseFeed(rdf));
    AssertJsonEqual(expected["jsonFeed"]!, FeedRssParser.ParseFeed(jsonFeed, new(ContentType: "application/feed+json")));

    var helpers = expected["helpers"]!.AsObject();
    Assert.Equal(helpers["detectRss"]!.GetValue<string>(), FeedRssParser.DetectFeedFormat(rss));
    Assert.Equal(helpers["detectAtom"]!.GetValue<string>(), FeedRssParser.DetectFeedFormat(atom));
    Assert.Equal(helpers["detectRdf"]!.GetValue<string>(), FeedRssParser.DetectFeedFormat(rdf));
    Assert.Equal(helpers["detectJson"]!.GetValue<string>(), FeedRssParser.DetectFeedFormat(jsonFeed));
    Assert.Equal(helpers["sanitized"]!.GetValue<string>(), FeedRssParser.SanitizeHtml(dirtyHtml));
    Assert.Equal(3600, FeedRssParser.ParseItunesDuration("3600"));
    Assert.Equal(2550, FeedRssParser.ParseItunesDuration("42:30"));
    Assert.Equal(6150, FeedRssParser.ParseItunesDuration("01:42:30"));
    Assert.Equal(40, FeedRssParser.SynthesizeItemId("Untitled", "2026-04-28T12:00:00.000Z").Length);

    Assert.Throws<FeedParseException>(() => FeedRssParser.ParseFeed("   "));
    Assert.Throws<FeedParseException>(() => FeedRssParser.ParseFeed("<html>not a feed</html>"));
  }

  private static void AssertJsonEqual(JsonNode expected, ParsedFeed actual)
  {
    var actualNode = JsonSerializer.SerializeToNode(actual, CamelOpts)!;
    Assert.True(JsonNode.DeepEquals(expected, actualNode), $"Expected:\n{expected.ToJsonString()}\nActual:\n{actualNode.ToJsonString()}");
  }
}
