defmodule Molecule.AiTranslation.Protection do
  @moduledoc false
  alias Molecule.Hosted.AI

  @entities %{
    "amp" => "&",
    "lt" => "<",
    "gt" => ">",
    "quot" => "\"",
    "apos" => "'",
    "nbsp" => "\u00A0"
  }
  defp escape(s, true), do: s

  defp escape(s, false),
    do:
      s
      |> String.replace("&", "&amp;")
      |> String.replace("<", "&lt;")
      |> String.replace(">", "&gt;")

  defp decode(s, true), do: s

  defp decode(s, false) do
    Regex.replace(~r/&(#[0-9]+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/i, s, fn _, code ->
      case String.downcase(code) do
        "#x" <> n -> <<String.to_integer(n, 16)::utf8>>
        "#" <> n -> <<String.to_integer(n)::utf8>>
        name -> Map.fetch!(@entities, name)
      end
    end)
  end

  def mask(text, kind, tokens, markup) do
    source = escape(text, markup)

    pattern =
      tokens
      |> Enum.uniq()
      |> Enum.reject(&(&1 == ""))
      |> Enum.map(&escape(&1, markup))
      |> Enum.sort_by(&AI.units/1, :desc)
      |> Enum.map_join("|", &Regex.escape/1)

    if pattern == "" do
      {source, %{}}
    else
      matches = Regex.scan(Regex.compile!(pattern), source, return: :index)

      {chunks, originals, last} =
        Enum.reduce(matches, {[], %{}, 0}, fn [{at, size}], {out, orig, pos} ->
          i = map_size(orig)

          tag =
            case kind do
              :llm -> "⟦#{i}⟧"
              :google -> "<span translate=\"no\">#{i}</span>"
              :deepl -> "<x>#{i}</x>"
            end

          original = decode(binary_part(source, at, size), markup)
          {[out, binary_part(source, pos, at - pos), tag], Map.put(orig, i, original), at + size}
        end)

      {IO.iodata_to_binary([chunks, binary_part(source, last, byte_size(source) - last)]),
       originals}
    end
  end

  def restore(text, kind, orig, markup) do
    regex =
      if kind == :google,
        do: ~r|<span translate="no">(\s*)(\d+)(\s*)</span>|u,
        else: ~r|<x>(\s*)(\d+)(\s*)</x>|u

    Regex.replace(regex, decode(text, markup), fn match, left, i, right ->
      case orig[String.to_integer(i)] do
        nil -> match
        token -> left <> token <> right
      end
    end)
  end
end

defmodule Molecule.AiTranslation.Remote do
  @moduledoc "Google Cloud Translation v2 and DeepL v2 clients with bounded retries and per-provider accounting."
  use Agent
  alias Molecule.AiTranslation.Protection
  alias Molecule.Hosted.AI
  @behaviour Molecule.AiTranslation

  def start_link(opts) do
    kind = Keyword.fetch!(opts, :kind)

    {prefix, base} =
      case kind do
        :google -> {"GOOGLE_TRANSLATE", "https://translation.googleapis.com"}
        :deepl -> {"DEEPL", "https://api.deepl.com"}
      end

    key = opts[:api_key] || System.get_env(prefix <> "_API_KEY", "")

    default =
      if kind == :deepl and String.ends_with?(key, ":fx"),
        do: "https://api-free.deepl.com",
        else: base

    url = opts[:base_url] || System.get_env(prefix <> "_BASE_URL") || default

    Agent.start_link(
      fn -> %{kind: kind, key: key, url: url, count: 0, opts: opts} end,
      Keyword.take(opts, [:name])
    )
  end

  def kind(pid), do: Agent.get(pid, & &1.kind)

  @impl true
  def get_usage(pid) do
    c = Agent.get(pid, & &1)

    if c.kind == :google do
      %{"characterCount" => c.count, "characterLimit" => :infinity}
    else
      data = request(c, "usage", "/v2/usage")
      %{"characterCount" => data["character_count"], "characterLimit" => data["character_limit"]}
    end
  end

  @impl true
  def get_supported_languages(pid, type) do
    c = Agent.get(pid, & &1)

    if c.kind == :google do
      data = request(c, "languages", "/language/translate/v2/languages?target=en")

      for row <- data["data"]["languages"],
          do: %{"language" => row["language"], "name" => row["name"] || row["language"]}
    else
      path =
        "/v2/languages" <>
          if(type in [nil, ""], do: "", else: "?type=" <> URI.encode_www_form(to_string(type)))

      for row <- request(c, "languages", path) do
        info = Map.take(row, ~w(language name))

        if Map.has_key?(row, "supports_formality"),
          do: Map.put(info, "supportsFormality", row["supports_formality"]),
          else: info
      end
    end
  end

  @impl true
  def translate(pid, p) do
    c = Agent.get(pid, & &1)
    texts = List.wrap(p["text"])
    batches = if c.kind == :deepl, do: Enum.chunk_every(texts, 50), else: google_batches(texts)
    %{"translations" => Enum.flat_map(batches, &batch(c, pid, p, &1))}
  end

  defp google_batches(texts) do
    Enum.chunk_while(
      texts,
      {[], 0, 0},
      fn text, {batch, n, len} ->
        units = AI.units(text)

        if n > 0 and (n >= 128 or len + units > 25000),
          do: {:cont, Enum.reverse(batch), {[text], 1, units}},
          else: {:cont, {[text | batch], n + 1, len + units}}
      end,
      fn
        {[], _, _} -> {:cont, nil}
        {batch, _, _} -> {:cont, Enum.reverse(batch), nil}
      end
    )
  end

  defp batch(c, pid, p, texts) do
    markup = Map.has_key?(p, "tagHandling")
    tokens = p["protect"] || []
    mask = c.kind == :google or tokens != []

    {values, originals} =
      Enum.map(texts, fn text ->
        if mask, do: Protection.mask(text, c.kind, tokens, markup), else: {text, nil}
      end)
      |> Enum.unzip()

    rows =
      case c.kind do
        :google ->
          body =
            optional(
              %{"q" => values, "format" => "html", "target" => p["targetLang"]},
              "source",
              p["sourceLang"]
            )

          data = request(c, "translate", "/language/translate/v2", body)
          units = Enum.sum(Enum.map(texts, &AI.units/1))
          Agent.update(pid, &%{&1 | count: &1.count + units})
          data["data"]["translations"]

        :deepl ->
          request(c, "translate", "/v2/translate", deepl_body(c, p, values, mask))["translations"]
      end

    for {row, i} <- Enum.with_index(rows) do
      text = row["translatedText"] || row["text"]

      source =
        if c.kind == :google,
          do: row["detectedSourceLanguage"] || p["sourceLang"] || "",
          else: row["detected_source_language"]

      restored =
        if mask,
          do: Protection.restore(text, c.kind, Enum.fetch!(originals, i), markup),
          else: text

      if source,
        do: %{"text" => restored, "detectedSourceLang" => source},
        else: %{"text" => restored}
    end
  end

  defp optional(m, _, v) when v in [nil, ""], do: m
  defp optional(m, k, v), do: Map.put(m, k, v)

  defp deepl_body(c, p, texts, mask) do
    form = p["formality"] || c.opts[:default_formality] || "default"
    model = p["modelType"] || c.opts[:default_model_type] || "latency_optimized"

    data =
      %{"text" => texts, "target_lang" => p["targetLang"]}
      |> optional("source_lang", p["sourceLang"])
      |> optional("formality", if(form != "default", do: form))
      |> optional("model_type", if(model != "latency_optimized", do: model))
      |> optional("preserve_formatting", p["preserveFormatting"])
      |> optional("glossary_id", p["glossaryId"])
      |> optional("tag_handling", p["tagHandling"])
      |> optional("context", p["context"])

    if mask,
      do: Map.merge(data, %{"tag_handling" => p["tagHandling"] || "xml", "ignore_tags" => ["x"]}),
      else: data
  end

  defp request(c, endpoint, path, body \\ nil, attempt \\ 0) do
    google = c.kind == :google

    headers =
      if google,
        do: [{"x-goog-api-key", c.key}],
        else: [{"authorization", "DeepL-Auth-Key " <> c.key}]

    args =
      [
        url: URI.merge(c.url, path) |> URI.to_string(),
        headers: headers,
        retry: false,
        redirect: false,
        decode_body: false
      ] ++
        Keyword.take(c.opts, [:plug, :receive_timeout]) ++
        if(body, do: [method: :post, json: body], else: [method: :get])

    %{status: status, body: raw} = r = Req.request!(Molecule.Services.connection(args))

    retry =
      status in [429, 500, 502, 503, 504] or
        (google and status == 403 and raw =~ ~r/rate ?limit/i) or (not google and status == 529)

    cond do
      status in 200..299 ->
        Jason.decode!(raw)

      retry and attempt < if(google, do: 5, else: 3) ->
        delay =
          case {google, Req.Response.get_header(r, "retry-after")} do
            {false, [v | _]} ->
              case Integer.parse(v) do
                {n, _} -> max(0, min(n * 1000, 60000))
                :error -> 0
              end

            _ ->
              min(1000 * Integer.pow(2, attempt), 30000)
          end

        (c.opts[:sleep] || (&Process.sleep/1)).(delay)
        request(c, endpoint, path, body, attempt + 1)

      true ->
        vendor = if google, do: "Google Translate", else: "DeepL"

        detail =
          case Jason.decode(raw) do
            {:ok, m} when is_map(m) ->
              if google, do: get_in(m, ["error", "message"]), else: m["message"]

            {:error, _} ->
              if AI.units(raw) in 1..199, do: raw

            _ ->
              nil
          end

        detail = if detail in [nil, ""], do: "HTTP #{status}", else: detail
        AI.fail(status, nil, "#{vendor} #{endpoint} API error (#{status}): #{detail}")
    end
  end
end
