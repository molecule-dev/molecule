defmodule Molecule.FeedTest do
  use ExUnit.Case, async: true
  alias Molecule.Feed

  test "published RSS, Atom and JSON feeds, validation, escaping, conditional requests and format cache" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/feed.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert length(ref["rows"]) == 6

    for row <- ref["rows"] do
      f = row["f"]
      opts = row["options"]
      assert Feed.serialize_rss2(f, opts) == row["rss"]
      assert Feed.serialize_atom1(f, opts) == row["atom"]
      assert Feed.serialize_json_feed(f, opts) == row["json"]
    end

    assert length(ref["cases"]) == 2

    for suite <- ref["cases"] do
      count = :counters.new(1, [])

      load = fn ->
        :counters.add(count, 1, 1)
        List.last(ref["rows"])["f"]
      end

      handler =
        Feed.create_feed_handler(load,
          cache_ttl_ms: suite["cacheTtlMs"],
          extensions: %{"xml" => "rss-2.0"}
        )

      assert length(suite["requests"]) == 9

      for [req, expected] <- suite["requests"] do
        actual = Jason.decode!(Jason.encode!(handler.(req)))
        assert actual["headers"] == expected["headers"]
        assert actual == expected
      end

      assert :counters.get(count, 1) == suite["calls"]
      assert :ok = handler.(:close)
    end

    assert length(ref["errors"]) == 8

    for [f, msg] <- ref["errors"] do
      assert_raise Feed.FeedSerializeError, msg, fn -> Feed.serialize_rss2(f) end
    end

    for [s, xml, url, wrapped] <- ref["strings"] do
      assert Feed.escape_xml(s) == xml
      assert Feed.escape_url(s) == url
      assert Feed.wrap_cdata(s) == wrapped
    end

    handler =
      Feed.create_feed_handler(fn -> raise "offline" end,
        on_error: fn e -> send(self(), e.message) end
      )

    assert %{status: 503, headers: %{}, body: ""} = handler.(%{"extension" => "rss"})
    assert_received "offline"
    assert :ok = handler.(:close)
  end
end
