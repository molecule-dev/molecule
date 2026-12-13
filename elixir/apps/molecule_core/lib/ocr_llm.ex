defmodule Molecule.Ocr.LLM do
  @behaviour Molecule.Ocr
  defmodule Error do
    defexception [:error_key, message: "The OCR model returned an error"]
  end

  @external_resource Path.expand("../priv/ai-prompts.json", __DIR__)
  @lines @external_resource |> File.read!() |> Jason.decode!() |> Map.fetch!("OCR_SYSTEM")
  def name, do: "llm"

  def system_prompt(instructions \\ nil) do
    Enum.join(@lines ++ if(instructions in [nil, ""], do: [], else: ["- " <> instructions]), "\n")
  end

  def user_prompt(language \\ nil) do
    "Transcribe all text in this image." <>
      if(language in [nil, ""],
        do: "",
        else: " The text is expected to be in \"#{language}\" — transcribe it in that language."
      )
  end

  @impl true
  def recognize(opts, input, options) do
    {mod, ref} = opts[:ai] || Molecule.AI.provider!()
    lang = options["language"] || opts[:language]
    bytes = input["data"]

    content = [
      %{type: "image", mediaType: input["mimeType"], data: Base.encode64(bytes)},
      %{type: "text", text: user_prompt(lang)}
    ]

    params = %{
      system: system_prompt(opts[:instructions]),
      messages: [%{role: "user", content: content}],
      maxTokens: opts[:max_output_tokens] || max(1024, min(32000, ceil(byte_size(bytes) / 2)))
    }

    params = if opts[:model] in [nil, ""], do: params, else: Map.put(params, :model, opts[:model])

    params =
      if is_nil(opts[:temperature]),
        do: params,
        else: Map.put(params, :temperature, opts[:temperature])

    answer =
      mod.chat(ref, params)
      |> Enum.reduce([], fn
        %{type: "text", content: text}, acc -> [text | acc]
        %{type: "error"} = e, _ -> raise Error, error_key: e[:errorKey]
        _, acc -> acc
      end)
      |> Enum.reverse()
      |> IO.iodata_to_binary()
      |> String.trim()

    text =
      case Regex.run(~r/^\x60{3}[a-zA-Z]*\n([\s\S]*?)\n\x60{3}$/, answer) do
        [_, inner] -> inner
        _ -> answer
      end

    %{"text" => text, "pages" => [%{"pageNumber" => 1, "text" => text}]}
  end
end
