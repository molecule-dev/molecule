defmodule Molecule.QuizTest do
  use ExUnit.Case, async: true
  alias Molecule.Quiz

  test "all six graders, normalization, speed bonus and strict schemas match npm" do
    {json, 0} = System.cmd("node", [Path.expand("../../../reference/quiz.mjs", __DIR__)])
    ref = Jason.decode!(json)

    fixture =
      Application.app_dir(:molecule_core, "priv/contract.json") |> File.read!() |> Jason.decode!()

    assert length(ref["rows"]) == length(fixture["quiz"])
    assert length(Enum.uniq_by(fixture["quiz"], & &1["question"]["kind"])) == 6

    for {c, row} <- Enum.zip(fixture["quiz"], ref["rows"]) do
      q = c["question"]
      assert row["grade"] == c["expected"]
      assert Quiz.grade(q, c["answer"], c["options"]) == row["grade"]

      assert Quiz.evaluate(q["kind"], q["payload"], c["answer"])
             |> Jason.encode!()
             |> Jason.decode!() == row["raw"]
    end

    for %{"name" => name, "value" => value, "valid" => valid} <- ref["schemas"] do
      assert Quiz.Schema.valid?(name, value) == valid, inspect({name, value})
    end

    for [a, b, n] <- ref["pairs"], do: assert(Quiz.distance(a, b) == n)
    for [a, b] <- ref["normalized"], do: assert(Quiz.normalize(a) == b)
  end
end
