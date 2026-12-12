defmodule Molecule.Feed.PodcastTest do
  use ExUnit.Case, async: true
  alias Molecule.Feed.Podcast

  test "published podcast channels, namespaces, episodes, transcripts, dates, duration and handler responses" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/podcast.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert length(ref["rows"]) == 6

    for row <- ref["rows"] do
      handler = Podcast.create_podcast_feed_handler(fn "demo" -> row["p"] end, row["options"])
      response = handler.(%{"params" => %{"id" => "demo"}})
      assert Jason.decode!(Jason.encode!(response)) == row["result"]

      if response.status == 200,
        do: assert(match?({:ok, _}, Saxy.SimpleForm.parse_string(response.body)))
    end

    assert length(ref["durations"]) == 8
    assert length(ref["dates"]) == 4

    for {key, fun} <- [
          {"durations", &Podcast.format_itunes_duration/1},
          {"dates", &Podcast.format_rfc822/1}
        ],
        item <- ref[key] do
      if msg = item["error"] do
        assert_raise ArgumentError, msg, fn -> fun.(item["v"]) end
      else
        assert fun.(item["v"]) == item["result"]
      end
    end

    for [s, xml, data] <- ref["strings"] do
      assert Podcast.escape_xml(s) == xml
      assert Podcast.wrap_cdata(s) == data
    end
  end
end
