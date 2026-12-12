defmodule Molecule.PublishingTest do
  use ExUnit.Case
  alias Molecule.{Sitemap, TextProvenance, Bond}
  alias Molecule.TextProvenance.Overlap

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/publishing.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  setup do
    old = for k <- ~w(sitemap text-provenance), do: {k, Bond.get(k)}
    on_exit(fn -> for {k, p} <- old, do: if(p, do: Bond.bond(k, p), else: Bond.unbond(k)) end)
  end

  test "published XML sitemaps, indexes, RSS and Atom bytes", %{ref: ref} do
    assert length(ref["xml"]) == 4

    for row <- ref["xml"] do
      pid =
        start_supervised!(
          {Sitemap.XML, [pretty: row["config"]["pretty"], xsl_url: row["config"]["xslUrl"]]},
          id: make_ref()
        )

      Sitemap.set_provider(Sitemap.XML, pid)
      for url <- ref["urls"], do: Sitemap.add_url(url)
      assert Sitemap.generate() == row["map"]
      assert Sitemap.generate() == row["empty"]
      Sitemap.add_url(List.last(ref["urls"]))
      assert Sitemap.generate() == row["simple"]
      assert Sitemap.generate_index(Enum.map(ref["urls"], & &1["loc"])) == row["index"]
      assert Sitemap.rss(ref["rss"]) == row["rss"]
      assert Sitemap.atom(ref["atom"]) == row["atom"]
    end
  end

  test "published overlap attribution, user subtraction, prompt and source ties", %{ref: ref} do
    TextProvenance.set_provider(Overlap)
    assert length(ref["cases"]) == 12

    for r <- ref["tokens"] do
      assert Overlap.words(r["text"]) == r["words"]
      assert Overlap.shingles(r["words"]) == r["shingles"]
      assert Overlap.shingles(r["words"], 2) == r["pairs"]
    end

    for row <- ref["cases"] do
      assert TextProvenance.attribute_text(row["input"]) |> Jason.encode!() |> Jason.decode!() ==
               row["output"]
    end
  end
end
