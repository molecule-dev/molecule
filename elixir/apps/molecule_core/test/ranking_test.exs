defmodule Molecule.RankingTest do
  use ExUnit.Case, async: true
  alias Molecule.{Ranking, SpacedRepetition, Slug}

  setup_all do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/ranking.mjs", __DIR__)])

    cases =
      Application.app_dir(:molecule_core, "priv/contract.json") |> File.read!() |> Jason.decode!()

    %{cases: cases, published: Jason.decode!(json)}
  end

  test "all ranking algorithms agree with npm and the TypeScript source", %{
    cases: cases,
    published: published
  } do
    assert length(cases["rank"]) == length(published["rank"])

    for {row, expected} <- Enum.zip(cases["rank"], published["rank"]) do
      assert expected == row["expected"]

      assert_in_delta Ranking.score(row["algorithm"], row["item"], row["context"]),
                      expected,
                      1.0e-12
    end

    assert_raise ArgumentError, fn -> Ranking.epoch_ms("invalid") end
    assert_raise ArgumentError, fn -> Ranking.score("unknown", %{}, %{}) end
    assert Ranking.hours_between(0, 3_600_000) == 1
    assert Enum.map([-1, 0, 1], &Ranking.sign/1) == [-1, 0, 1]
  end

  test "all SM2 grades and intervals agree with published review states", %{
    cases: cases,
    published: published
  } do
    assert length(cases["review"]) == length(published["review"])

    for {row, expected} <- Enum.zip(cases["review"], published["review"]) do
      {:ok, now, _} = DateTime.from_iso8601(row["now"])
      assert SpacedRepetition.initial(now) == published["initial"]
      assert expected == row["expected"]
      assert SpacedRepetition.review(row["state"], row["grade"], now) == expected
    end
  end

  test "folding, boundaries and collision resolution match npm", %{
    cases: cases,
    published: published
  } do
    assert length(cases["slug"]) == length(published["slug"])

    for {row, expected} <- Enum.zip(cases["slug"], published["slug"]) do
      assert expected == row["expected"]
      assert Slug.slugify(row["text"], row["options"]) == expected
    end

    assert Slug.unique("Café", &(&1 in ["cafe", "cafe-2"])) == published["unique"]
    assert Slug.unique("!", fn _ -> false end) == "item"

    assert Slug.unique("First", fn _ -> false end, %{"alwaysSuffix" => true}) =~
             ~r/^first-[a-z0-9]{6}$/

    assert_raise ArgumentError, fn -> Slug.unique("title", fn _ -> true end) end
  end
end
