defmodule Molecule.SlugTest do
  use ExUnit.Case
  alias Molecule.Slug

  test "table collisions, excluded IDs, boundaries and retry limits match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/slug.mjs", __DIR__)])
    ref = Jason.decode!(json)

    for {opts, value} <- Enum.zip(ref["edges"], ref["values"]) do
      assert Slug.slugify("One Two Three", opts) == value
    end

    attempts = :counters.new(1, [])

    assert_raise ArgumentError, ref["reason"], fn ->
      Slug.unique(
        "!",
        fn candidate ->
          assert candidate =~ ~r/^item-([a-z0-9]{6}|[a-z0-9]{12})$/
          :counters.add(attempts, 1, 1)
          true
        end,
        %{"fallback" => "", "alwaysSuffix" => true}
      )
    end

    assert :counters.get(attempts, 1) == ref["attempts"]
    repo = Molecule.Database.repo()

    assert {:error, :done} =
             repo.transaction(fn ->
               repo.query!("CREATE TEMPORARY TABLE items (id VARCHAR(30), slug VARCHAR(30))")
               repo.query!("INSERT INTO items VALUES ('1','cafe'), ('2','cafe-2')")

               choices =
                 for id <- [nil, "1", "2", "3"],
                     do: Slug.unique_in_table("items", "slug", "Café", %{"excludeId" => id})

               assert choices == ref["choices"]
               repo.rollback(:done)
             end)
  end
end
