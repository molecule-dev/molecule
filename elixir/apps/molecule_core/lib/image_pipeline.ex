defmodule Molecule.AI.ImagePipeline do
  @moduledoc "Apply prompt modifiers, select a provider model and normalize generation outcomes."
  alias Molecule.{AI, AiImageGeneration}
  @external_resource Path.expand("../priv/ai-prompts.json", __DIR__)
  @system @external_resource
          |> File.read!()
          |> Jason.decode!()
          |> Map.fetch!("DEFAULT_ENHANCE_SYSTEM")

  def apply_style_to_prompt(prompt, modifier) do
    case String.trim(modifier || "") do
      "" -> prompt
      style -> prompt <> ", " <> style
    end
  end

  def default_resolve_model(model, _) when model in [nil, ""], do: nil
  def default_resolve_model("gpt-image" <> _ = model, _), do: model
  def default_resolve_model("dall-e" <> _ = model, _), do: model
  def default_resolve_model("reverie-print", "openai"), do: "dall-e-3"
  def default_resolve_model(_, "openai"), do: "gpt-image-1"
  def default_resolve_model(_, _), do: nil

  def run_image_generation(p) do
    case AiImageGeneration.get_provider() do
      nil ->
        outcome("queued", nil, nil, nil)

      {mod, ref} ->
        resolver = p[:resolveModel] || (&default_resolve_model/2)
        model = resolver.(p[:model], p[:provider] || "openai")

        params = %{
          "prompt" => apply_style_to_prompt(p.prompt, p[:stylePromptModifier]),
          "size" => p[:size] || "1024x1024",
          "style" => p[:style] || "natural"
        }

        generate(mod, ref, if(model, do: Map.put(params, "model", model), else: params))
    end
  end

  defp generate(mod, ref, params) do
    r = mod.generate(ref, params)
    first = List.first(r["images"] || []) || %{}

    url =
      first["url"] ||
        if(first["base64"] not in [nil, ""], do: "data:image/png;base64," <> first["base64"])

    if url in [nil, ""],
      do: outcome("failed", url, first["revisedPrompt"], "Provider returned no image"),
      else: outcome("succeeded", url, first["revisedPrompt"], nil)
  rescue
    e -> outcome("failed", nil, nil, Exception.message(e))
  end

  defp outcome(status, url, revised, error),
    do: %{status: status, imageUrl: url, revisedPrompt: revised, error: error}

  def enhance_prompt(p) do
    selected = if p[:providerName] not in [nil, ""], do: AI.by_name(p.providerName)
    fallback = %{text: p.prompt, enhanced: false}

    case selected || AI.get_provider() do
      nil ->
        fallback

      {mod, ref} ->
        params = %{
          maxTokens: p[:maxTokens] || 600,
          temperature: p[:temperature] || 0.7,
          system: p[:system] || @system,
          messages: [%{role: "user", content: p.prompt}]
        }

        text =
          mod.chat(ref, params)
          |> Enum.reduce_while("", fn
            %{type: "text"} = e, s -> {:cont, s <> (e[:content] || e[:text] || "")}
            %{type: "error"}, _ -> {:halt, ""}
            _, s -> {:cont, s}
          end)
          |> String.trim()

        if text == "", do: fallback, else: %{text: text, enhanced: true}
    end
  catch
    _, _ -> %{text: p.prompt, enhanced: false}
  end
end
