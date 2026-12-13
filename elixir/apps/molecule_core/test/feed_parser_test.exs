defmodule Molecule.Feed.ParserTest do
  use ExUnit.Case, async: true
  alias Molecule.Feed.Parser

  test "published feed detection, RSS, Atom, JSON and RDF normalization, generated ids, enclosures and HTML filtering" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/parser.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert length(ref["rows"]) == 18

    for row <- ref["rows"] do
      assert Parser.detect_feed_format(row["body"]) == row["format"]
      parse = fn -> Parser.parse_feed(row["body"], %{"sanitizeHtml" => row["sanitizeHtml"]}) end

      if msg = row["error"] do
        assert_raise Parser.FeedParseError, msg, parse
      else
        actual = Jason.decode!(Jason.encode!(parse.()))
        assert actual["feed"] == row["result"]["feed"]
        assert actual["items"] == row["result"]["items"]
      end
    end

    for [s, result] <- ref["strings"], do: assert(Parser.sanitize_html(s) == result)

    assert_raise Parser.FeedParseError, "XML parse error: DTD disabled", fn ->
      Parser.parse_feed("<!DOCTYPE rss><rss/>")
    end
  end
end
