using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class FeedRssTests
{
  [Fact]
  public async Task SerializersAndHandlerMatchPublishedFeedRss()
  {
    var feed = new Feed(
      Title: "Dev & Notes <v2>",
      Link: "https://example.com",
      Description: "Engineering posts & updates",
      FeedUrl: "https://example.com/feed.xml",
      Language: "en-US",
      UpdatedAt: "2026-04-28T15:00:00.000Z",
      Authors: [new FeedAuthor("Ada Lovelace", "ada@example.com", "https://example.com/ada", "https://example.com/ada.png")],
      Copyright: "2026 Example",
      ImageUrl: "https://example.com/logo.png",
      Categories: ["engineering", "dotnet"],
      Itunes: new FeedChannelItunes(
        Author: "Ada Lovelace",
        Owner: new FeedChannelItunesOwner("Ada", "ada@example.com"),
        ImageUrl: "https://example.com/cover.jpg",
        Explicit: false,
        Categories: ["Technology"],
        Summary: "Show summary ]]> end",
        Type: "episodic"),
      Items:
      [
        new FeedItem(
          Id: "https://example.com/posts/1",
          Title: "Hello <world> & friends",
          Link: "https://example.com/posts/1?a=1&b=2",
          Summary: "<p>Short ]]> summary</p>",
          Content: "<p>Full body</p>",
          ContentIsHtml: true,
          Authors: [new FeedAuthor("Ada", "ada@example.com", "https://example.com/ada")],
          PublishedAt: "2026-04-27T10:30:00.000Z",
          UpdatedAt: "2026-04-28T12:00:00.000Z",
          Categories: ["release"],
          Enclosures: [new FeedItemEnclosure("https://cdn.example.com/ep1.mp3", "audio/mpeg", 4096, "Episode 1", 185)],
          Itunes: new FeedItemItunes(185, "https://cdn.example.com/ep1.jpg", "Ada", true, 1, 2, "Episode ]]> summary")),
        new FeedItem(
          Id: "urn:post:2",
          Title: "Plain text entry",
          Link: "javascript:alert(1)",
          Content: "Just plain text & symbols <tag>",
          ContentIsHtml: false,
          Authors: [new FeedAuthor("Grace")],
          PublishedAt: "2026-04-26T08:00:00.000Z")
      ]);

    var payload = JsonSerializer.Serialize(new
    {
      feed = new
      {
        title = feed.Title,
        link = feed.Link,
        description = feed.Description,
        feedUrl = feed.FeedUrl,
        language = feed.Language,
        updatedAt = feed.UpdatedAt,
        authors = new[] { new { name = "Ada Lovelace", email = "ada@example.com", url = "https://example.com/ada", avatarUrl = "https://example.com/ada.png" } },
        copyright = feed.Copyright,
        imageUrl = feed.ImageUrl,
        categories = feed.Categories,
        itunes = new
        {
          author = "Ada Lovelace",
          owner = new { name = "Ada", email = "ada@example.com" },
          imageUrl = "https://example.com/cover.jpg",
          @explicit = false,
          categories = new[] { "Technology" },
          summary = "Show summary ]]> end",
          type = "episodic"
        },
        items = new object[]
        {
          new
          {
            id = "https://example.com/posts/1",
            title = "Hello <world> & friends",
            link = "https://example.com/posts/1?a=1&b=2",
            summary = "<p>Short ]]> summary</p>",
            content = "<p>Full body</p>",
            contentIsHtml = true,
            authors = new[] { new { name = "Ada", email = "ada@example.com", url = "https://example.com/ada" } },
            publishedAt = "2026-04-27T10:30:00.000Z",
            updatedAt = "2026-04-28T12:00:00.000Z",
            categories = new[] { "release" },
            enclosures = new[] { new { url = "https://cdn.example.com/ep1.mp3", type = "audio/mpeg", length = 4096, title = "Episode 1", durationSeconds = 185 } },
            itunes = new { durationSeconds = 185, imageUrl = "https://cdn.example.com/ep1.jpg", author = "Ada", @explicit = true, episode = 1, season = 2, summary = "Episode ]]> summary" }
          },
          new
          {
            id = "urn:post:2",
            title = "Plain text entry",
            link = "javascript:alert(1)",
            content = "Just plain text & symbols <tag>",
            contentIsHtml = false,
            authors = new[] { new { name = "Grace" } },
            publishedAt = "2026-04-26T08:00:00.000Z"
          }
        }
      },
      rawText = "a & b <c> \"d\" 'e'\u0007\t\n",
      cdataText = "a ]]> b\u0000c",
      safeUrl = "https://example.com/x?a=1&b=2",
      evilUrl = "javascript:alert(1)"
    });

    var expected = (await Published.RunJson("feed-rss.mjs", payload)).AsObject();

    Assert.Equal(expected["rssPretty"]!.GetValue<string>(), FeedRss.SerializeRss2(feed, new(Pretty: true)));
    Assert.Equal(expected["rssCompact"]!.GetValue<string>(), FeedRss.SerializeRss2(feed, new(Pretty: false)));
    Assert.Equal(expected["atomPretty"]!.GetValue<string>(), FeedRss.SerializeAtom1(feed, new(Pretty: true)));
    Assert.Equal(expected["atomCompact"]!.GetValue<string>(), FeedRss.SerializeAtom1(feed, new(Pretty: false)));
    Assert.Equal(expected["jsonCompact"]!.GetValue<string>(), FeedRss.SerializeJsonFeed(feed, new(Pretty: false)));
    Assert.Equal(expected["jsonPretty"]!.GetValue<string>(), FeedRss.SerializeJsonFeed(feed, new(Pretty: true)));

    var escapes = expected["escapes"]!.AsObject();
    Assert.Equal(escapes["xml"]!.GetValue<string>(), FeedRss.EscapeXml("a & b <c> \"d\" 'e'\u0007\t\n"));
    Assert.Equal(escapes["cdata"]!.GetValue<string>(), FeedRss.WrapCdata("a ]]> b\u0000c"));
    Assert.Equal(escapes["safeUrl"]!.GetValue<string>(), FeedRss.EscapeUrl("https://example.com/x?a=1&b=2"));
    Assert.Equal(escapes["evilUrl"]!.GetValue<string>(), FeedRss.EscapeUrl("javascript:alert(1)"));

    var ex = Assert.Throws<FeedSerializeException>(() => FeedRss.SerializeRss2(feed with { Description = "" }));
    var missingDesc = expected["missingDescError"]!.AsObject();
    Assert.Equal(missingDesc["message"]!.GetValue<string>(), ex.Message);
    Assert.Equal(missingDesc["format"]!.GetValue<string>(), ex.Format);

    var loads = 0;
    var handle = FeedRss.CreateFeedHandler(new CreateFeedHandlerOptions(
      LoadFeed: () =>
      {
        loads++;
        return Task.FromResult(feed);
      },
      CacheTtlMs: 60_000));
    var first = await handle(new FeedRequest("rss"));
    var cached304 = await handle(new FeedRequest("rss", first.Headers["ETag"]));
    var missing404 = await handle(new FeedRequest("yaml"));

    var failing = FeedRss.CreateFeedHandler(new CreateFeedHandlerOptions(
      LoadFeed: () => throw new InvalidOperationException("db offline")));
    var failed503 = await failing(new FeedRequest("json"));

    var handlerExpected = expected["handler"]!.AsObject();
    Assert.Equal(handlerExpected["loads"]!.GetValue<int>(), loads);
    Assert.Equal(handlerExpected["first"]!["status"]!.GetValue<int>(), first.Status);
    Assert.Equal(handlerExpected["first"]!["body"]!.GetValue<string>(), first.Body);
    Assert.Equal(handlerExpected["first"]!["headers"]!["ETag"]!.GetValue<string>(), first.Headers["ETag"]);
    Assert.Equal(handlerExpected["first"]!["headers"]!["Content-Type"]!.GetValue<string>(), first.Headers["Content-Type"]);
    Assert.Equal(handlerExpected["first"]!["headers"]!["Cache-Control"]!.GetValue<string>(), first.Headers["Cache-Control"]);
    Assert.Equal(handlerExpected["cached304"]!["status"]!.GetValue<int>(), cached304.Status);
    Assert.Equal(handlerExpected["cached304"]!["headers"]!["ETag"]!.GetValue<string>(), cached304.Headers["ETag"]);
    Assert.Equal(handlerExpected["missing404"]!["status"]!.GetValue<int>(), missing404.Status);
    Assert.Equal(handlerExpected["failed503"]!["status"]!.GetValue<int>(), failed503.Status);
  }
}
