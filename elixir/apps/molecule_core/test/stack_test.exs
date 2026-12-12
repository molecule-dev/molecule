defmodule Molecule.StackTest do
  use ExUnit.Case, async: true
  alias Molecule.Stack

  test "V8 and Mozilla parsing, path normalization, hashes and stable grouping match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/stack.mjs", __DIR__)])
    ref = Jason.decode!(json)

    fixture =
      Application.app_dir(:molecule_core, "priv/contract.json") |> File.read!() |> Jason.decode!()

    assert length(fixture["stack"]) + 1 == length(ref["rows"])

    for {c, row} <- Enum.zip(fixture["stack"], ref["rows"]) do
      assert c["expected"] == row["expected"]
    end

    for row <- ref["rows"] do
      input = row["input"]
      opts = row["options"]
      frames = Stack.parse(input["stack"])
      assert frames == row["frames"]
      assert Enum.map(frames, &Stack.normalize(&1, opts)) == row["normalized"]
      assert Stack.fingerprint(input, opts) == row["expected"]
    end

    assert Stack.group(Enum.map(fixture["stack"], & &1["input"])) == ref["allGroups"]
    errors = for row <- fixture["stack"], row["options"] == %{}, do: row["input"]
    assert Stack.group(errors) == ref["groups"]
    assert ref["groups"] == fixture["groups"]
  end
end
