defmodule Molecule.AiImageGeneration.Hosted do
  @behaviour Molecule.AiImageGeneration
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"

  def limits,
    do: %{
      maxPromptChars: 2000,
      maxImages: 4,
      models: ~w(gpt-image-1.5 gpt-image-1 gpt-image-1-mini),
      sizes: ~w(1024x1024 1024x1536 1536x1024),
      qualities: ~w(low medium high)
    }

  @impl true
  def generate(opts, input) do
    hints = Hosted.hints("ai-image-generation")
    prompt = input["prompt"]

    unless is_binary(prompt) and String.trim(prompt) != "",
      do: AI.fail(400, nil, "The prompt must be non-empty text.")

    size = AI.units(prompt)

    if size > 2000,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The prompt is #{size} characters. " <> hints[413]
        )

    n = input["n"]

    if Map.has_key?(input, "n") and not (is_number(n) and trunc(n) == n and n >= 1 and n <= 4),
      do: Hosted.invalid(~s("n" must be an integer from 1 to 4.))

    for {field, values} <- [
          {"model", limits().models},
          {"size", limits().sizes},
          {"quality", limits().qualities}
        ],
        Map.has_key?(input, field),
        input[field] not in values do
      suffix =
        if field == "quality",
          do: ~s( — "auto" is not served because it has no published per-image price.),
          else: "."

      Hosted.invalid(~s("#{field}" must be one of: ) <> Enum.join(values, ", ") <> suffix)
    end

    body = Map.take(input, ~w(prompt n model size quality))

    case Hosted.post(
           Keyword.put_new(opts, :timeout_ms, 120_000),
           "image-generation/generate",
           body,
           hints
         ) do
      %{"images" => images} = r when is_list(images) ->
        %{r | "images" => Enum.map(images, &Map.take(&1, ~w(base64 revisedPrompt seed)))}

      _ ->
        AI.fail(502, nil, "molecule.dev returned a malformed image-generation response.")
    end
  end
end

defmodule Molecule.AiSpeech.Hosted do
  @behaviour Molecule.AiSpeech
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"
  def limits, do: %{maxSynthesizeChars: 4096, maxTranscribeBytes: 12_582_912}

  defp post(opts, path, data),
    do:
      Hosted.post(
        Keyword.put_new(opts, :timeout_ms, 120_000),
        "speech/" <> path,
        data,
        Hosted.hints("ai-speech")
      )

  defp optional(data, fields),
    do: data |> Map.take(fields) |> Map.reject(fn {_, v} -> v in [nil, 0, "", false] end)

  @impl true
  def synthesize(opts, params) do
    body = %{
      "input" => params["input"],
      "voice" => params["voice"] || opts[:default_voice] || "alloy",
      "model" => params["model"] || opts[:default_tts_model] || "tts-1"
    }

    r = post(opts, "synthesize", Map.merge(body, optional(params, ~w(responseFormat speed))))
    %{"audio" => Base.decode64!(r["audio"]), "contentType" => r["contentType"]}
  end

  @impl true
  def transcribe(opts, params) do
    size = byte_size(params["audio"])

    if size > 12_582_912,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The audio is #{size} bytes; the hosted service accepts at most 12582912. " <>
            Hosted.hints("ai-speech")[413]
        )

    post(
      opts,
      "transcribe",
      Map.put(
        optional(params, ~w(filename model language prompt)),
        "audio",
        Base.encode64(params["audio"])
      )
    )
  end
end
