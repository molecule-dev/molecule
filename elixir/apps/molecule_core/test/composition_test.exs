defmodule Molecule.AI.CompositionTest do
  use ExUnit.Case
  alias Molecule.{AI, Bond}
  alias Molecule.AI.Composition

  def chat(_, p) do
    send(self(), {:prompt, Jason.decode!(Jason.encode!(p))})
    {first, last} = String.split_at(Process.get(:reply), 2)

    [
      %{type: "thinking", content: "skip"},
      %{type: "text", content: first},
      %{type: "text", content: last}
    ]
  end

  setup_all do
    Code.ensure_loaded!(Composition)
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/composition.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert length(ref) == 20
    %{ref: ref}
  end

  setup do
    old = Bond.get("ai")
    AI.set_provider({__MODULE__, []})
    on_exit(fn -> if old, do: Bond.bond("ai", old), else: Bond.unbond("ai") end)
  end

  defp compare(c, fun) do
    Process.put(:reply, c["reply"])
    assert fun.() == c["result"]
    assert_received {:prompt, prompt}
    assert prompt == c["prompt"]
  end

  test "published email composer tones, reply context and malformed output", %{ref: ref} do
    for c <- Enum.take(ref, 7) do
      options =
        Jason.decode!(Jason.encode!(c["opts"]), keys: :atoms!) |> Map.put(:model, "fixture")

      compare(c, fn -> Composition.compose_email(options) end)
    end
  end

  test "published quiz generation, ordered answer keys, partial credit and malformed output", %{
    ref: ref
  } do
    for c <- Enum.drop(ref, 7) do
      opts = c["opts"]

      if opts["quiz"] do
        compare(c, fn ->
          Composition.grade_responses(%{
            quiz: opts["quiz"],
            responses: opts["responses"],
            model: "fixture"
          })
        end)
      else
        options = Jason.decode!(Jason.encode!(opts), keys: :atoms!) |> Map.put(:model, "fixture")
        compare(c, fn -> Composition.generate_quiz(options) end)
      end
    end
  end
end
