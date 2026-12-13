defmodule Molecule.LocalesTest do
  use ExUnit.Case, async: true
  alias Molecule.Locales

  setup_all do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/locales.mjs", __DIR__)])
    catalogs = :json.decode(json)
    assert Enum.sort(Map.keys(catalogs)) == Enum.sort(Locales.packages())
    %{published: catalogs}
  end

  for package <- Locales.packages() do
    @package package
    test "published locale exports for #{package}", %{published: published} do
      expected = Map.fetch!(published, @package)
      assert map_size(expected) > 0
      assert Locales.exports!(@package) == expected
      assert Locales.messages!(@package, "en") == Map.fetch!(expected, "en")
    end
  end

  test "rejects paths outside the locale catalog" do
    assert_raise KeyError, fn -> Locales.catalog!("../ai-models") end
  end
end
