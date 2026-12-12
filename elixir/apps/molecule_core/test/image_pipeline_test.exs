defmodule Molecule.AI.ImagePipelineTest do
  use ExUnit.Case
  alias Molecule.{AI, Bond, AiImageGeneration}
  alias Molecule.AI.ImagePipeline
  defp json(v), do: Jason.decode!(Jason.encode!(v))

  def generate(_, p) do
    send(self(), {:params, p})
    row = Process.get(:image)
    if row["fail"], do: raise("test failure")
    %{"images" => row["images"]}
  end

  def chat(name, p) do
    send(self(), {:chat, name, json(p)})

    case Process.get(:mode) do
      "empty" ->
        [%{type: "text", content: "   "}]

      "ok" ->
        [
          %{type: "thinking", content: "skip"},
          %{type: "text", content: "  Green"},
          %{type: "text", text: " fields  "}
        ]

      "throw" ->
        raise "offline"

      "error" ->
        [%{type: "text", content: "  Green"}, %{type: "error"}]
    end
  end

  test "published image pipeline queued state, style, model and prompt enhancement fallbacks" do
    Code.ensure_loaded!(ImagePipeline)

    prior =
      for key <- ["ai", "ai-image-generation"] do
        old = Bond.get(key)
        Bond.unbond(key)
        {key, old}
      end

    on_exit(fn ->
      Bond.unbond("ai", "named")
      for {key, old} <- prior, do: if(old, do: Bond.bond(key, old), else: Bond.unbond(key))
    end)

    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/image_pipeline.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert json(ImagePipeline.run_image_generation(%{prompt: "Landscape"})) == ref["queued"]
    assert json(ImagePipeline.enhance_prompt(%{prompt: "Landscape"})) == ref["plain"]
    AiImageGeneration.set_provider({__MODULE__, []})
    assert length(ref["images"]) == 20

    for row <- ref["images"] do
      Process.put(:image, row)
      p = Jason.decode!(Jason.encode!(row["input"]), keys: :atoms!)
      assert json(ImagePipeline.run_image_generation(p)) == row["result"]
      assert_received {:params, params}
      assert params == row["params"]
    end

    AI.set_provider("named", {__MODULE__, "named"})
    AI.set_provider({__MODULE__, "default"})
    assert length(ref["chats"]) == 12

    for row <- ref["chats"] do
      Process.put(:mode, row["mode"])
      p = Jason.decode!(Jason.encode!(row["input"]), keys: :atoms!)
      assert json(ImagePipeline.enhance_prompt(p)) == row["result"]
      assert_received {:chat, name, params}
      assert name == row["name"]
      assert params == row["params"]
    end
  end
end
