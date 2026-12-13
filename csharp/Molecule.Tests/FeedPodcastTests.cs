using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Utilities;
using Xunit;

namespace Molecule.Tests;

public sealed class FeedPodcastTests
{
  [Fact]
  public async Task PodcastSerializerAndHandlerMatchPublishedFeedPodcast()
  {
    var buildDate = DateTimeOffset.Parse("2026-05-01T12:34:56Z");
    var podcast = new Podcast(
      Title: "Systems & Signals <Live>",
      Link: "https://podcast.example.com",
      Description: "Weekly chats ]]> about runtimes.",
      Language: "en-us",
      Copyright: "2026 Example",
      Author: "Jane Smith",
      ImageUrl: "https://podcast.example.com/cover.jpg?a=1&b=2",
      Categories: [new PodcastCategory("Technology", "Tech News"), new PodcastCategory("Science")],
      Explicit: true,
      Type: "serial",
      Owner: new PodcastOwner("Jane Smith", "jane@example.com"),
      FeedUrl: "https://podcast.example.com/feed.xml",
      Episodes:
      [
        new PodcastEpisode(
          Guid: "ep-001",
          Title: "Pilot & Setup",
          Link: "https://podcast.example.com/ep-001",
          Description: "Welcome ]]> listeners.",
          ContentEncoded: "<p>Show notes ]]> end</p>",
          Author: "Jane Smith",
          ImageUrl: "https://podcast.example.com/ep1.jpg",
          PublishedAt: "2026-05-01T12:00:00Z",
          DurationSeconds: 1830.8,
          EpisodeNumber: 1,
          SeasonNumber: 1,
          EpisodeType: "full",
          Explicit: false,
          Enclosure: new PodcastEnclosure("https://cdn.example.com/ep-001.mp3?sig=a&b=2", 12345678.9, "audio/mpeg"),
          Transcripts:
          [
            new PodcastTranscript("https://cdn.example.com/ep-001.vtt", "text/vtt", "en", "captions"),
            new PodcastTranscript("https://cdn.example.com/ep-001.txt", "text/plain")
          ]),
        new PodcastEpisode(
          Guid: "ep-002",
          Title: "Deep Dive",
          DurationSeconds: 3661,
          EpisodeType: "bonus",
          Enclosure: new PodcastEnclosure("https://cdn.example.com/ep-002.mp3", -5, "audio/mpeg"))
      ]);

    var payload = JsonSerializer.Serialize(new
    {
      buildDate = "2026-05-01T12:34:56Z",
      rawText = "x & y <z> \"q\" 's'",
      cdataText = "first ]]> second",
      podcast = new
      {
        title = podcast.Title,
        link = podcast.Link,
        description = podcast.Description,
        language = podcast.Language,
        copyright = podcast.Copyright,
        author = podcast.Author,
        imageUrl = podcast.ImageUrl,
        categories = new object[] { new { text = "Technology", subText = "Tech News" }, new { text = "Science" } },
        @explicit = true,
        type = "serial",
        owner = new { name = "Jane Smith", email = "jane@example.com" },
        feedUrl = podcast.FeedUrl,
        episodes = new object[]
        {
          new
          {
            guid = "ep-001",
            title = "Pilot & Setup",
            link = "https://podcast.example.com/ep-001",
            description = "Welcome ]]> listeners.",
            contentEncoded = "<p>Show notes ]]> end</p>",
            author = "Jane Smith",
            imageUrl = "https://podcast.example.com/ep1.jpg",
            publishedAt = "2026-05-01T12:00:00Z",
            durationSeconds = 1830.8,
            episodeNumber = 1,
            seasonNumber = 1,
            episodeType = "full",
            @explicit = false,
            enclosure = new { url = "https://cdn.example.com/ep-001.mp3?sig=a&b=2", length = 12345678.9, type = "audio/mpeg" },
            transcripts = new object[]
            {
              new { url = "https://cdn.example.com/ep-001.vtt", type = "text/vtt", language = "en", rel = "captions" },
              new { url = "https://cdn.example.com/ep-001.txt", type = "text/plain" }
            }
          },
          new
          {
            guid = "ep-002",
            title = "Deep Dive",
            durationSeconds = 3661,
            episodeType = "bonus",
            enclosure = new { url = "https://cdn.example.com/ep-002.mp3", length = -5, type = "audio/mpeg" }
          }
        }
      }
    });

    var expected = (await Published.RunJson("feed-podcast.mjs", payload)).AsObject();

    Assert.Equal(expected["withPodcastNs"]!.GetValue<string>(), FeedPodcast.SerializePodcastRss(podcast, new(IncludePodcastNamespace: true, BuildDate: buildDate)));
    Assert.Equal(expected["withoutPodcastNs"]!.GetValue<string>(), FeedPodcast.SerializePodcastRss(podcast, new(IncludePodcastNamespace: false, BuildDate: buildDate)));

    var helpers = expected["helpers"]!.AsObject();
    Assert.Equal(helpers["xml"]!.GetValue<string>(), FeedPodcast.EscapeXml("x & y <z> \"q\" 's'"));
    Assert.Equal(helpers["cdata"]!.GetValue<string>(), FeedPodcast.WrapCdata("first ]]> second"));
    Assert.Equal(helpers["shortDuration"]!.GetValue<string>(), FeedPodcast.FormatItunesDuration(125.9));
    Assert.Equal(helpers["longDuration"]!.GetValue<string>(), FeedPodcast.FormatItunesDuration(3661));
    Assert.Equal(helpers["rfc822"]!.GetValue<string>(), FeedPodcast.FormatRfc822("2026-05-01T12:34:56Z"));

    Assert.Throws<ArgumentOutOfRangeException>(() => FeedPodcast.FormatItunesDuration(-1));
    Assert.Throws<ArgumentOutOfRangeException>(() => FeedPodcast.FormatRfc822("not-a-date"));

    var handler = FeedPodcast.CreatePodcastFeedHandler(new CreatePodcastFeedHandlerOptions(
      Load: id => Task.FromResult(id == "show-1" ? podcast : null),
      SerializerOptions: new(BuildDate: buildDate)));
    var ok = await handler(new PodcastFeedRequest("show-1"));
    var missing = await handler(new PodcastFeedRequest("missing"));

    Assert.Equal(expected["ok"]!["status"]!.GetValue<int>(), ok.Status);
    Assert.Equal(expected["ok"]!["headers"]!["Content-Type"]!.GetValue<string>(), ok.Headers["Content-Type"]);
    Assert.Equal(expected["ok"]!["body"]!.GetValue<string>(), ok.Body);
    Assert.Equal(expected["missing"]!["status"]!.GetValue<int>(), missing.Status);
    Assert.Equal(expected["missing"]!["headers"]!["Content-Type"]!.GetValue<string>(), missing.Headers["Content-Type"]);
    Assert.Equal(expected["missing"]!["body"]!.GetValue<string>(), missing.Body);
  }
}
