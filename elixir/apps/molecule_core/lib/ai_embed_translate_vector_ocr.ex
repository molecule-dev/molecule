defmodule Molecule.AiEmbeddings.EmbeddingGemma do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-embeddings-embeddinggemma`.
  """
  @behaviour Molecule.AiEmbeddings

  @default_model "onnx-community/embeddinggemma-2-ONNX"
  @matryoshka_dimensions [768, 512, 256, 128]
  @audio_sample_rate 16_000
  @task_names %{
    "search" => "search result",
    "question-answering" => "question answering",
    "fact-checking" => "fact checking",
    "code-retrieval" => "code retrieval",
    "classification" => "classification",
    "clustering" => "clustering",
    "similarity" => "sentence similarity"
  }
  @symmetric_tasks MapSet.new(["classification", "clustering", "similarity"])

  def name, do: "embeddinggemma"
  def default_model, do: @default_model
  def matryoshka_dimensions, do: @matryoshka_dimensions
  def audio_sample_rate, do: @audio_sample_rate

  def embedding_task?(task) when is_binary(task), do: Map.has_key?(@task_names, task)
  def embedding_task?(_), do: false

  def create_provider(opts \\ []) do
    model =
      opts[:model] || System.get_env("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL") || @default_model

    dtype = opts[:dtype] || System.get_env("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE") || "q8"
    device = opts[:device] || System.get_env("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE") || "cpu"

    raw_modalities =
      case opts[:modalities] || System.get_env("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES") do
        nil ->
          ["text"]

        list when is_list(list) ->
          list

        s when is_binary(s) ->
          s |> String.split(",") |> Enum.map(&String.trim/1) |> Enum.reject(&(&1 == ""))
      end

    if "video" in raw_modalities do
      raise "EmbeddingGemma: video is not supported in Node — Transformers.js decodes video only in a browser. Embed sampled frames as images, or use @molecule/api-ai-embeddings-gemini."
    end

    modalities = Enum.uniq(["text" | raw_modalities])

    dims =
      case opts[:dimensions] || System.get_env("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS") do
        nil -> 768
        n when is_integer(n) -> n
        s when is_binary(s) -> String.to_integer(s)
      end

    if dims not in @matryoshka_dimensions do
      raise "EmbeddingGemma: dimensions must be one of 768, 512, 256, 128 (got #{dims}) — only these sizes are trained."
    end

    task = opts[:task] || System.get_env("MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK") || "search"

    if not embedding_task?(task) do
      raise ~s(EmbeddingGemma: unknown task "#{task}")
    end

    batch_size =
      case opts[:batch_size] || System.get_env("MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE") do
        n when is_integer(n) and n >= 1 ->
          n

        s when is_binary(s) ->
          case Integer.parse(s) do
            {n, ""} when n >= 1 -> n
            _ -> 16
          end

        _ ->
          16
      end

    opts
    |> Keyword.put(:model, model)
    |> Keyword.put(:dtype, dtype)
    |> Keyword.put(:device, device)
    |> Keyword.put(:modalities, modalities)
    |> Keyword.put(:dimensions, dims)
    |> Keyword.put(:task, task)
    |> Keyword.put(:batch_size, batch_size)
    |> Keyword.put_new(:apply_prefixes, true)
  end

  def apply_task_prefix(text, task \\ "search", input_type \\ "document") when is_binary(text) do
    if not embedding_task?(task) do
      raise ~s(EmbeddingGemma: unknown task "#{task}")
    end

    cond do
      Regex.match?(~r/^(task|title): /, text) ->
        text

      MapSet.member?(@symmetric_tasks, task) or input_type == "query" ->
        "task: #{Map.fetch!(@task_names, task)} | query: #{text}"

      true ->
        "title: none | text: #{text}"
    end
  end

  def truncate_embedding(vector, dimensions) when is_list(vector) and is_integer(dimensions) do
    if dimensions not in @matryoshka_dimensions do
      raise "EmbeddingGemma: dimensions must be one of 768, 512, 256, 128 (got #{dimensions}) — only these sizes are trained."
    end

    head = Enum.take(vector, dimensions)
    norm = :math.sqrt(Enum.reduce(head, 0.0, fn x, acc -> acc + x * x end))

    if norm == 0.0 do
      head
    else
      Enum.map(head, &(&1 / norm))
    end
  end

  @impl true
  def embed(opts, params) do
    cfg = create_provider(opts)
    raw = params["input"]
    texts = if is_list(raw), do: raw, else: [raw]
    task = params["task"] || cfg[:task]
    input_type = params["inputType"] || "document"
    dims = params["dimensions"] || cfg[:dimensions]

    if dims not in @matryoshka_dimensions do
      raise "EmbeddingGemma: dimensions must be one of 768, 512, 256, 128 (got #{dims}) — only these sizes are trained."
    end

    prefixed =
      if cfg[:apply_prefixes] != false do
        Enum.map(texts, &apply_task_prefix(&1, task, input_type))
      else
        texts
      end

    worker = cfg[:worker] || raise("EmbeddingGemma: no ONNX inference worker configured.")

    embeddings =
      if prefixed == [] do
        []
      else
        prefixed
        |> Enum.chunk_every(cfg[:batch_size])
        |> Enum.flat_map(fn batch -> worker.embed_texts.(batch) end)
        |> Enum.map(&truncate_embedding(&1, dims))
      end

    %{
      "embeddings" => embeddings,
      "model" => cfg[:model],
      "usage" => %{"promptTokens" => 0, "totalTokens" => 0}
    }
  end

  @impl true
  def embed_query(opts, text) do
    res = embed(opts, %{"input" => text, "inputType" => "query"})
    List.first(res["embeddings"]) || []
  end

  @impl true
  def embed_documents(opts, texts) do
    res = embed(opts, %{"input" => texts, "inputType" => "document"})
    res["embeddings"]
  end

  @impl true
  def embed_content(opts, params) do
    cfg = create_provider(opts)
    inputs = params["inputs"] || []
    task = params["task"] || cfg[:task]
    input_type = params["inputType"] || "document"
    dims = params["dimensions"] || cfg[:dimensions]

    if dims not in @matryoshka_dimensions do
      raise "EmbeddingGemma: dimensions must be one of 768, 512, 256, 128 (got #{dims}) — only these sizes are trained."
    end

    prepared =
      Enum.map(inputs, fn item ->
        if not is_nil(item["video"]) do
          raise "EmbeddingGemma: video is not supported in Node — Transformers.js decodes video only in a browser. Embed sampled frames as images, or use @molecule/api-ai-embeddings-gemini."
        end

        has_text = is_binary(item["text"]) and item["text"] != ""
        has_img = not is_nil(item["image"])
        has_audio = not is_nil(item["audio"])

        if not has_text and not has_img and not has_audio do
          raise "EmbeddingGemma: an embedContent input needs text, image or audio"
        end

        if has_img and "image" not in cfg[:modalities] do
          raise "EmbeddingGemma: image input needs the image encoder — create the provider with modalities: ['text', 'image']."
        end

        if has_audio and "audio" not in cfg[:modalities] do
          raise "EmbeddingGemma: audio input needs the audio encoder — create the provider with modalities: ['text', 'audio']."
        end

        text = item["text"] || ""

        text =
          if has_img and not String.contains?(text, "<|image|>"),
            do: text <> " <|image|>",
            else: text

        text =
          if has_audio and not String.contains?(text, "<|audio|>"),
            do: text <> " <|audio|>",
            else: text

        text =
          if cfg[:apply_prefixes] != false and text != "" do
            apply_task_prefix(text, task, input_type)
          else
            text
          end

        Map.put(item, "preparedText", text)
      end)

    worker = cfg[:worker] || raise("EmbeddingGemma: no ONNX inference worker configured.")

    embeddings =
      prepared
      |> worker.embed_content.()
      |> Enum.map(&truncate_embedding(&1, dims))

    %{
      "embeddings" => embeddings,
      "model" => cfg[:model],
      "usage" => %{"promptTokens" => 0, "totalTokens" => 0}
    }
  end
end

defmodule Molecule.AiEmbeddings.Local do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-embeddings-local`.
  """
  @behaviour Molecule.AiEmbeddings

  @default_model "Xenova/bge-small-en-v1.5"
  @default_batch_size 32
  @default_timeout_ms 300_000
  @max_timeout_ms 2_147_483_647

  def name, do: "local"
  def default_model, do: @default_model

  def create_provider(opts \\ []) do
    model = opts[:model] || System.get_env("MOL_EMBEDDINGS_LOCAL_MODEL") || @default_model

    batch_size =
      case opts[:batch_size] || System.get_env("MOL_EMBEDDINGS_LOCAL_BATCH_SIZE") do
        n when is_integer(n) and n >= 1 ->
          n

        s when is_binary(s) ->
          case Integer.parse(s) do
            {n, ""} when n >= 1 -> n
            _ -> @default_batch_size
          end

        _ ->
          @default_batch_size
      end

    timeout_ms =
      case opts[:request_timeout_ms] || System.get_env("MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS") do
        n when is_integer(n) and n >= 1 ->
          min(n, @max_timeout_ms)

        s when is_binary(s) ->
          case Integer.parse(s) do
            {n, ""} when n >= 1 -> min(n, @max_timeout_ms)
            _ -> @default_timeout_ms
          end

        _ ->
          @default_timeout_ms
      end

    {:ok, state_agent} = Agent.start_link(fn -> %{closed: false} end)

    opts
    |> Keyword.put(:model, model)
    |> Keyword.put(:batch_size, batch_size)
    |> Keyword.put(:request_timeout_ms, timeout_ms)
    |> Keyword.put_new(:pooling, "cls")
    |> Keyword.put_new(:normalize, true)
    |> Keyword.put(:state_agent, state_agent)
  end

  def close(opts) do
    if agent = opts[:state_agent] do
      if Process.alive?(agent) do
        Agent.update(agent, &%{&1 | closed: true})
      end
    end

    if is_function(opts[:on_close], 0), do: opts[:on_close].()
    :ok
  end

  @impl true
  def embed(opts, params) do
    if agent = opts[:state_agent] do
      if Process.alive?(agent) and Agent.get(agent, & &1.closed) do
        raise "Local embeddings provider is closed"
      end
    end

    raw = params["input"]
    texts = if is_list(raw), do: raw, else: [raw]
    model = opts[:model] || @default_model
    batch_size = opts[:batch_size] || @default_batch_size

    if texts == [] do
      %{
        "embeddings" => [],
        "model" => model,
        "usage" => %{"promptTokens" => 0, "totalTokens" => 0}
      }
    else
      worker = opts[:worker] || raise("Local embeddings: no inference worker configured.")

      embeddings =
        texts
        |> Enum.chunk_every(batch_size)
        |> Enum.flat_map(fn batch ->
          res = worker.(batch)

          if not is_list(res) or
               not Enum.all?(res, fn row -> is_list(row) and Enum.all?(row, &is_number/1) end) do
            raise ArgumentError, "Embedding model output must be a batch of numeric vectors"
          end

          res
        end)

      %{
        "embeddings" => embeddings,
        "model" => model,
        "usage" => %{"promptTokens" => 0, "totalTokens" => 0}
      }
    end
  end

  @impl true
  def embed_query(opts, text) do
    res = embed(opts, %{"input" => text})
    List.first(res["embeddings"]) || []
  end

  @impl true
  def embed_documents(_opts, []), do: []

  @impl true
  def embed_documents(opts, texts) do
    embed(opts, %{"input" => texts})["embeddings"]
  end
end

defmodule Molecule.AiTranslation.Amazon do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-translation-amazon`.
  Uses AWS JSON 1.1 with SigV4 (`translate` service).
  """
  @behaviour Molecule.AiTranslation
  use Agent

  @max_bytes 10_000

  def name, do: "amazon"

  def start_link(opts \\ []) do
    Agent.start_link(fn -> %{opts: opts, chars: 0} end)
  end

  def resolve_region(opts \\ []) do
    opts[:region] ||
      System.get_env("AWS_TRANSLATE_REGION") ||
      System.get_env("AWS_REGION") ||
      "us-east-1"
  end

  def mask_text(text, protect) when is_binary(text) and is_list(protect) do
    tokens =
      protect
      |> Enum.uniq()
      |> Enum.reject(&(&1 == ""))
      |> Enum.sort_by(&String.length/1, :desc)

    if tokens == [] do
      %{masked: text, originals: [], offset: 0}
    else
      existing =
        Regex.scan(~r/\{\{\s*(\d+)\s*\}\}/, text)
        |> Enum.map(fn [_, n] -> String.to_integer(n) end)

      offset = if existing == [], do: 0, else: Enum.max(existing) + 1
      pattern = tokens |> Enum.map_join("|", &Regex.escape/1) |> Regex.compile!()
      matches = Regex.scan(pattern, text, return: :index)

      {chunks, originals, last} =
        Enum.reduce(matches, {[], [], 0}, fn [{at, len}], {acc, orig, pos} ->
          idx = length(orig)
          orig_str = binary_part(text, at, len)
          placeholder = "{{#{offset + idx}}}"
          {[acc, binary_part(text, pos, at - pos), placeholder], orig ++ [orig_str], at + len}
        end)

      masked = IO.iodata_to_binary([chunks, binary_part(text, last, byte_size(text) - last)])
      %{masked: masked, originals: originals, offset: offset}
    end
  end

  def unmask_text(text, originals, offset) when is_binary(text) and is_list(originals) do
    count = length(originals)

    if count == 0 do
      text
    else
      Regex.replace(~r/\{\{\s*(\d+)\s*\}\}/, text, fn full, digits ->
        n = String.to_integer(digits)

        if n >= offset and n < offset + count do
          Enum.at(originals, n - offset)
        else
          full
        end
      end)
    end
  end

  @impl true
  def translate(ref, params) do
    opts = resolve_opts(ref)
    raw_texts = params["text"]
    texts = if is_list(raw_texts), do: raw_texts, else: [raw_texts]
    protect = params["protect"] || []

    formality =
      case params["formality"] do
        f when f in ["more", "prefer_more"] -> "FORMAL"
        f when f in ["less", "prefer_less"] -> "INFORMAL"
        _ -> nil
      end

    try do
      results =
        Enum.map(texts, fn raw ->
          if not is_binary(raw) or raw == "" do
            raise "Amazon Translate needs a non-empty text per call."
          end

          %{masked: masked, originals: originals, offset: offset} = mask_text(raw, protect)
          bytes = byte_size(masked)

          if bytes > @max_bytes do
            raise "Amazon Translate accepts up to 10,000 bytes of text per call, got #{bytes} bytes. Split the text and call again (TranslateText takes ONE text per call)."
          end

          body =
            %{
              "Text" => masked,
              "SourceLanguageCode" => params["sourceLang"] || "auto",
              "TargetLanguageCode" => params["targetLang"]
            }
            |> then(
              &if(formality, do: Map.put(&1, "Settings", %{"Formality" => formality}), else: &1)
            )
            |> then(
              &if(params["glossaryId"],
                do: Map.put(&1, "TerminologyNames", [params["glossaryId"]]),
                else: &1
              )
            )

          data = aws_call!(opts, "AWSShineFrontendService_20170701.TranslateText", body)
          if is_pid(ref), do: Agent.update(ref, &%{&1 | chars: &1.chars + String.length(raw)})

          %{
            "text" => unmask_text(data["TranslatedText"] || "", originals, offset),
            "detectedSourceLang" => data["SourceLanguageCode"] || params["sourceLang"] || ""
          }
        end)

      %{"translations" => results}
    rescue
      e ->
        Molecule.Analytics.track_bond_failure(%{
          bond: "ai-translation-amazon",
          operation: "translate",
          error: e
        })

        reraise e, __STACKTRACE__
    end
  end

  @impl true
  def get_supported_languages(ref, _type \\ "source") do
    opts = resolve_opts(ref)

    data =
      aws_call!(opts, "AWSShineFrontendService_20170701.ListLanguages", %{
        "DisplayLanguageCode" => "en"
      })

    Enum.map(data["Languages"] || [], fn l ->
      %{"language" => l["LanguageCode"], "name" => l["LanguageName"]}
    end)
  end

  @impl true
  def get_usage(ref) do
    chars = if is_pid(ref), do: Agent.get(ref, & &1.chars), else: 0
    %{"characterCount" => chars, "characterLimit" => :infinity}
  end

  defp resolve_opts(pid) when is_pid(pid), do: Agent.get(pid, & &1.opts)
  defp resolve_opts(opts) when is_list(opts), do: opts

  defp aws_call!(opts, target, body) do
    ak = opts[:access_key_id] || System.get_env("AWS_ACCESS_KEY_ID")
    sk = opts[:secret_access_key] || System.get_env("AWS_SECRET_ACCESS_KEY")
    st = opts[:session_token] || System.get_env("AWS_SESSION_TOKEN")
    region = resolve_region(opts)

    if ak in [nil, ""] or sk in [nil, ""] do
      raise "AWS credentials (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY) are required for Amazon Translate."
    end

    endpoint =
      opts[:endpoint] || System.get_env("AWS_TRANSLATE_ENDPOINT") ||
        "https://translate.#{region}.amazonaws.com/"

    sig_opts =
      [access_key_id: ak, secret_access_key: sk, region: region, service: :translate] ++
        if(st not in [nil, ""], do: [token: st], else: [])

    args =
      [
        method: :post,
        url: endpoint,
        headers: [
          {"content-type", "application/x-amz-json-1.1"},
          {"x-amz-target", target}
        ],
        body: Jason.encode!(body),
        aws_sigv4: sig_opts,
        redirect: false,
        retry: false,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    resp = Req.request!(Molecule.Services.connection(args))

    if resp.status in 200..299 do
      Jason.decode!(to_string(resp.body))
    else
      raise "Amazon Translate API error (#{resp.status}): #{to_string(resp.body)}"
    end
  end
end

defmodule Molecule.AiTranslation.Bergamot do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-translation-bergamot`.
  """
  @behaviour Molecule.AiTranslation
  use Agent

  @default_records_url "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records"
  @default_attachments_url "https://firefox-settings-attachments.cdn.mozilla.net/"
  @max_model_major_version 2
  @no_space_script ~r/[\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}\x{3000}-\x{303F}\x{FF00}-\x{FFEF}]/u
  @entities %{
    "amp" => "&",
    "lt" => "<",
    "gt" => ">",
    "quot" => "\"",
    "apos" => "'",
    "nbsp" => "\u00A0"
  }

  defmodule UnsupportedPairError do
    defexception [:message, :code, :source_lang, :target_lang]
  end

  def name, do: "bergamot"
  def default_records_url, do: @default_records_url
  def default_attachments_url, do: @default_attachments_url
  def max_model_major_version, do: @max_model_major_version

  def start_link(opts \\ []) do
    Agent.start_link(fn -> %{opts: opts, chars: 0} end)
  end

  def to_bergamot_language(nil), do: "en"
  def to_bergamot_language(""), do: "en"

  def to_bergamot_language(code) when is_binary(code) do
    lower = code |> String.trim() |> String.replace("_", "-") |> String.downcase()

    cond do
      lower in ["zh", "zh-cn", "zh-sg", "zh-hans"] ->
        "zh-Hans"

      lower in ["zh-tw", "zh-hk", "zh-mo", "zh-hant"] or
          Regex.match?(~r/-(hant|tw|hk|mo)(-|$)/, lower) ->
        "zh-Hant"

      true ->
        primary = lower |> String.split("-") |> List.first()

        case primary do
          "no" -> "nb"
          "iw" -> "he"
          "in" -> "id"
          "tl" -> "fil"
          other -> other
        end
    end
  end

  def escape_html(s) when is_binary(s) do
    s
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
  end

  def decode_entities(s) when is_binary(s) do
    Regex.replace(~r/&(#[0-9]+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/i, s, fn _, code ->
      case String.downcase(code) do
        "#x" <> hex -> <<String.to_integer(hex, 16)::utf8>>
        "#" <> dec -> <<String.to_integer(dec)::utf8>>
        named -> Map.fetch!(@entities, named)
      end
    end)
  end

  def mask_tokens(text, protect) when is_binary(text) and is_list(protect) do
    tokens =
      protect
      |> Enum.uniq()
      |> Enum.reject(&(&1 == ""))
      |> Enum.sort_by(&String.length/1, :desc)

    if tokens == [] do
      {text, []}
    else
      pattern = tokens |> Enum.map_join("|", &Regex.escape/1) |> Regex.compile!()
      matches = Regex.scan(pattern, text, return: :index)

      {chunks, origs, last} =
        Enum.reduce(matches, {[], [], 0}, fn [{at, len}], {acc, o, pos} ->
          i = length(o)
          val = binary_part(text, at, len)
          {[acc, binary_part(text, pos, at - pos), "⟦#{i}⟧"], o ++ [val], at + len}
        end)

      {IO.iodata_to_binary([chunks, binary_part(text, last, byte_size(text) - last)]), origs}
    end
  end

  def tokens_intact?(translated, count) when is_binary(translated) and is_integer(count) do
    found =
      Regex.scan(~r/⟦(\d+)⟧/u, translated)
      |> Enum.map(fn [_, d] -> String.to_integer(d) end)

    length(found) == count and
      Enum.sort(found) == if(count == 0, do: [], else: Enum.to_list(0..(count - 1)))
  end

  def unmask_tokens(translated, origs) do
    Regex.replace(~r/⟦(\d+)⟧/u, translated, fn full, d ->
      Enum.at(origs, String.to_integer(d)) || full
    end)
  end

  def mask_html(text, protect, markup? \\ false) do
    tokens =
      protect
      |> Enum.uniq()
      |> Enum.reject(&(&1 == ""))
      |> Enum.sort_by(&String.length/1, :desc)

    if tokens == [] do
      {if(markup?, do: text, else: escape_html(text)), []}
    else
      pattern = tokens |> Enum.map_join("|", &Regex.escape/1) |> Regex.compile!()
      matches = Regex.scan(pattern, text, return: :index)

      {chunks, origs, last} =
        Enum.reduce(matches, {[], [], 0}, fn [{at, len}], {acc, o, pos} ->
          i = length(o)
          before = binary_part(text, pos, at - pos)
          before_safe = if markup?, do: before, else: escape_html(before)
          val = binary_part(text, at, len)
          {[acc, before_safe, ~s(<x id="#{i}"></x>)], o ++ [val], at + len}
        end)

      tail = binary_part(text, last, byte_size(text) - last)
      tail_safe = if markup?, do: tail, else: escape_html(tail)
      {IO.iodata_to_binary([chunks, tail_safe]), origs}
    end
  end

  def unmask_html(translated, origs, markup? \\ false) do
    restored =
      Regex.replace(~r/(\s*)<x\s+id="(\d+)"[^>]*>(?:<\/x>)?(\s*)/i, translated, fn full,
                                                                                   left_ws,
                                                                                   d,
                                                                                   right_ws ->
        case Enum.at(origs, String.to_integer(d)) do
          nil ->
            full

          val ->
            l = if left_ws != "" and not Regex.match?(@no_space_script, val), do: " ", else: ""
            r = if right_ws != "" and not Regex.match?(@no_space_script, val), do: " ", else: ""
            l <> val <> r
        end
      end)

    if markup?, do: restored, else: decode_entities(restored)
  end

  def matches_server?(nil), do: true
  def matches_server?(""), do: true

  def matches_server?(expr) when is_binary(expr) do
    env = %{"appinfo.OS" => "Linux", "channel" => "release"}

    expr
    |> String.split("||")
    |> Enum.any?(fn or_part ->
      or_part
      |> String.split("&&")
      |> Enum.all?(fn clause ->
        case Regex.run(
               ~r/env\.([A-Za-z0-9_.]+)\s*(==|!=)\s*['"]([^'"]*)['"]/,
               String.trim(clause)
             ) do
          [_, key, "==", val] -> Map.get(env, key) == val
          [_, key, "!=", val] -> Map.get(env, key) != val
          _ -> true
        end
      end)
    end)
  end

  def select_model_set(records, from_lang, to_lang) when is_list(records) do
    roles = MapSet.new(["model", "lex", "vocab", "srcvocab", "trgvocab"])

    grouped =
      records
      |> Enum.filter(fn r ->
        r["fromLang"] == from_lang and r["toLang"] == to_lang and
          MapSet.member?(roles, r["fileType"]) and
          matches_server?(r["filter_expression"]) and
          Regex.match?(~r/^\d+\.\d+$/, r["version"] || "")
      end)
      |> Enum.group_by(& &1["version"])
      |> Enum.filter(fn {ver, recs} ->
        [maj, _min] = String.split(ver, ".") |> Enum.map(&String.to_integer/1)
        by_type = Map.new(recs, &{&1["fileType"], &1})

        maj <= @max_model_major_version and
          Map.has_key?(by_type, "model") and
          Map.has_key?(by_type, "lex") and
          (Map.has_key?(by_type, "vocab") or
             (Map.has_key?(by_type, "srcvocab") and Map.has_key?(by_type, "trgvocab")))
      end)
      |> Enum.sort_by(
        fn {ver, _} ->
          [maj, min] = String.split(ver, ".") |> Enum.map(&String.to_integer/1)
          {maj, min}
        end,
        :desc
      )

    case grouped do
      [{ver, recs} | _] -> %{"version" => ver, "files" => Map.new(recs, &{&1["fileType"], &1})}
      [] -> nil
    end
  end

  def available_pairs(records) when is_list(records) do
    records
    |> Enum.map(&{&1["fromLang"], &1["toLang"]})
    |> Enum.uniq()
    |> Enum.filter(fn {f, t} -> select_model_set(records, f, t) != nil end)
  end

  @impl true
  def translate(ref, params) do
    opts = if is_pid(ref), do: Agent.get(ref, & &1.opts), else: ref
    raw_texts = params["text"]
    texts = if is_list(raw_texts), do: raw_texts, else: [raw_texts]
    src = to_bergamot_language(params["sourceLang"] || "en")
    tgt = to_bergamot_language(params["targetLang"])
    protect = params["protect"] || []
    markup? = params["tagHandling"] != nil

    if is_pid(ref) do
      chars = Enum.reduce(texts, 0, &(&2 + String.length(&1)))
      Agent.update(ref, &%{&1 | chars: &1.chars + chars})
    end

    if src == tgt do
      %{"translations" => Enum.map(texts, &%{"text" => &1, "detectedSourceLang" => src})}
    else
      records = opts[:records] || []
      legs = resolve_legs!(records, src, tgt)
      engine = opts[:engine] || raise("Bergamot: no WASM translation engine configured.")

      translated =
        Enum.map(texts, fn text ->
          cond do
            protect == [] and not markup? ->
              run_legs(engine, legs, text, false)

            not markup? ->
              {masked, origs} = mask_tokens(text, protect)
              pass1 = run_legs(engine, legs, masked, false)

              if tokens_intact?(pass1, length(origs)) do
                unmask_tokens(pass1, origs)
              else
                {html_in, origs2} = mask_html(text, protect, false)
                pass2 = run_legs(engine, legs, html_in, true)
                unmask_html(pass2, origs2, false)
              end

            true ->
              {html_in, origs} = mask_html(text, protect, true)
              pass = run_legs(engine, legs, html_in, true)
              unmask_html(pass, origs, true)
          end
        end)

      %{"translations" => Enum.map(translated, &%{"text" => &1, "detectedSourceLang" => src})}
    end
  end

  defp resolve_legs!(records, src, tgt) do
    cond do
      select_model_set(records, src, tgt) != nil ->
        [{src, tgt}]

      src != "en" and tgt != "en" and
        select_model_set(records, src, "en") != nil and
          select_model_set(records, "en", tgt) != nil ->
        [{src, "en"}, {"en", tgt}]

      true ->
        missing =
          if src != "en" and tgt != "en" do
            m =
              if(select_model_set(records, src, "en") == nil, do: ["#{src}→en"], else: []) ++
                if(select_model_set(records, "en", tgt) == nil, do: ["en→#{tgt}"], else: [])

            Enum.join(m, ", ")
          else
            "#{src}→#{tgt}"
          end

        raise UnsupportedPairError,
          message:
            "Bergamot has no model for #{src}→#{tgt} (missing: #{missing}). Use another translation provider for this language.",
          code: "UNSUPPORTED_LANGUAGE_PAIR",
          source_lang: src,
          target_lang: tgt
    end
  end

  defp run_legs(engine, legs, text, html?) do
    Enum.reduce(legs, text, fn {from, to}, acc ->
      engine.translate.(from, to, acc, html?)
    end)
  end

  @impl true
  def get_supported_languages(ref, type \\ "source") do
    opts = if is_pid(ref), do: Agent.get(ref, & &1.opts), else: ref
    pairs = available_pairs(opts[:records] || [])

    langs =
      pairs
      |> Enum.flat_map(fn
        {from, "en"} when type == "source" -> [from]
        {"en", to} when type == "target" -> [to]
        _ -> []
      end)
      |> Kernel.++(["en"])
      |> Enum.uniq()
      |> Enum.sort()

    Enum.map(langs, &%{"language" => &1, "name" => &1})
  end

  @impl true
  def get_usage(ref) do
    chars = if is_pid(ref), do: Agent.get(ref, & &1.chars), else: 0
    %{"characterCount" => chars, "characterLimit" => :infinity}
  end
end

defmodule Molecule.AiTranslation.Madlad do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-translation-madlad`.
  """
  @behaviour Molecule.AiTranslation
  use Agent
  alias Molecule.AiMedia.Helpers

  @external_resource Path.expand("../priv/language_names.json", __DIR__)
  @language_names @external_resource |> File.read!() |> Jason.decode!() |> Map.fetch!("languages")

  @default_base_url "http://127.0.0.1:8765"
  @default_batch_size 32
  @default_beam_size 1
  @default_max_length 256
  @default_timeout_ms 600_000
  @max_retries 3

  defp marker_forms do
    [
      %{write: &"[#{&1}]", regex: ~r/\[\s*(\d+)\s*\]/},
      %{write: &"<x#{&1}/>", regex: ~r/<\s*x\s*(\d+)\s*\/?\s*>/},
      %{write: &"⟦#{&1}⟧", regex: ~r/⟦\s*(\d+)\s*⟧/u}
    ]
  end

  defmodule UnsupportedLanguageError do
    defexception [:message, :code, :target_lang]
  end

  def name, do: "madlad"
  def language_name(code), do: Map.get(@language_names, code, code)

  def start_link(opts \\ []) do
    Agent.start_link(fn -> %{opts: opts, chars: 0, languages: nil} end)
  end

  def to_madlad_language(code, known \\ nil) when is_binary(code) do
    known_set = if is_list(known), do: MapSet.new(known), else: known

    if known_set && MapSet.member?(known_set, code) do
      code
    else
      lower = code |> String.trim() |> String.replace("_", "-") |> String.downcase()

      cond do
        lower in ["zh", "zh-cn", "zh-sg", "zh-hans"] ->
          "zh"

        lower in ["zh-tw", "zh-hk", "zh-mo", "zh-hant"] or
            Regex.match?(~r/-(hant|tw|hk|mo)(-|$)/, lower) ->
          "zh_Hant"

        true ->
          primary = lower |> String.split("-") |> List.first()

          case primary do
            "nb" -> "no"
            "iw" -> "he"
            "in" -> "id"
            "tl" -> "fil"
            other -> other
          end
      end
    end
  end

  def split_protected(text, protect) when is_binary(text) and is_list(protect) do
    tokens =
      protect
      |> Enum.uniq()
      |> Enum.reject(&(&1 == ""))
      |> Enum.sort_by(&String.length/1, :desc)

    if tokens == [] do
      %{pieces: [text], originals: []}
    else
      pattern = tokens |> Enum.map_join("|", &Regex.escape/1) |> Regex.compile!()
      matches = Regex.scan(pattern, text, return: :index)

      {pieces, origs, last} =
        Enum.reduce(matches, {[], [], 0}, fn [{at, len}], {ps, os, pos} ->
          {ps ++ [binary_part(text, pos, at - pos)], os ++ [binary_part(text, at, len)], at + len}
        end)

      %{pieces: pieces ++ [binary_part(text, last, byte_size(text) - last)], originals: origs}
    end
  end

  def mask_with(pieces, form) do
    pieces
    |> Enum.with_index()
    |> Enum.map_join("", fn
      {p, 0} -> p
      {p, i} -> form.write.(i - 1) <> p
    end)
  end

  def markers_intact?(translated, count, form) do
    found =
      Regex.scan(form.regex, translated)
      |> Enum.map(fn [_, d] -> String.to_integer(d) end)

    length(found) == count and
      Enum.sort(found) == if(count == 0, do: [], else: Enum.to_list(0..(count - 1)))
  end

  def unmask_with(translated, origs, form) do
    Regex.replace(form.regex, translated, fn full, d ->
      Enum.at(origs, String.to_integer(d)) || full
    end)
  end

  def translatable?(piece), do: Regex.match?(~r/[\p{L}\p{N}]/u, piece)

  def assemble_pieces(pieces, origs) do
    pieces
    |> Enum.with_index()
    |> Enum.map_join("", fn {p, i} ->
      if i < length(origs), do: p <> Enum.at(origs, i), else: p
    end)
  end

  @impl true
  def translate(ref, params) do
    opts = if is_pid(ref), do: Agent.get(ref, & &1.opts), else: ref
    raw_texts = params["text"]
    texts = if is_list(raw_texts), do: raw_texts, else: [raw_texts]
    protect = params["protect"] || []
    known = fetch_languages!(ref, opts)
    target = to_madlad_language(params["targetLang"], known)

    if not MapSet.member?(known, target) do
      raise UnsupportedLanguageError,
        message:
          ~s|MADLAD-400 has no target language "#{params["targetLang"]}" (looked for <2#{target}>).|,
        code: "UNSUPPORTED_LANGUAGE",
        target_lang: params["targetLang"]
    end

    if is_pid(ref) do
      chars = Enum.reduce(texts, 0, &(&2 + String.length(&1)))
      Agent.update(ref, &%{&1 | chars: &1.chars + chars})
    end

    results =
      if protect == [] do
        translate_batch!(opts, texts, target)
      else
        translate_protected!(opts, texts, protect, target)
      end

    detected = params["sourceLang"] || ""
    %{"translations" => Enum.map(results, &%{"text" => &1, "detectedSourceLang" => detected})}
  end

  defp translate_protected!(opts, texts, protect, target) do
    splits = Enum.map(texts, &split_protected(&1, protect))
    pending = Enum.with_index(splits)

    {done, remaining} =
      Enum.reduce(marker_forms(), {%{}, pending}, fn form, {acc, todo} ->
        if todo == [] do
          {acc, []}
        else
          masked_inputs = Enum.map(todo, fn {sp, _idx} -> mask_with(sp.pieces, form) end)
          outputs = translate_batch!(opts, masked_inputs, target)

          Enum.zip(todo, outputs)
          |> Enum.reduce({acc, []}, fn {{sp, idx}, out}, {a, rem_list} ->
            if markers_intact?(out, length(sp.originals), form) do
              {Map.put(a, idx, unmask_with(out, sp.originals, form)), rem_list}
            else
              {a, rem_list ++ [{sp, idx}]}
            end
          end)
        end
      end)

    final_map =
      Enum.reduce(remaining, done, fn {sp, idx}, acc ->
        rebuilt =
          Enum.map(sp.pieces, fn piece ->
            if translatable?(piece) do
              [_, lead, core, trail] = Regex.run(~r/^(\s*)([\s\S]*?)(\s*)$/, piece)
              [tr] = translate_batch!(opts, [core], target)
              lead <> tr <> trail
            else
              piece
            end
          end)

        Map.put(acc, idx, assemble_pieces(rebuilt, sp.originals))
      end)

    for i <- 0..(length(texts) - 1), do: Map.fetch!(final_map, i)
  end

  @impl true
  def get_supported_languages(ref, _type \\ "source") do
    opts = if is_pid(ref), do: Agent.get(ref, & &1.opts), else: ref

    fetch_languages!(ref, opts)
    |> MapSet.to_list()
    |> Enum.sort()
    |> Enum.map(&%{"language" => &1, "name" => language_name(&1)})
  end

  @impl true
  def get_usage(ref) do
    chars = if is_pid(ref), do: Agent.get(ref, & &1.chars), else: 0
    %{"characterCount" => chars, "characterLimit" => :infinity}
  end

  defp fetch_languages!(ref, opts) do
    cached = if is_pid(ref), do: Agent.get(ref, & &1.languages), else: nil

    if cached do
      cached
    else
      data = sidecar_request!(opts, :get, "/languages", nil, 0)
      set = MapSet.new(data["languages"] || [])
      if is_pid(ref), do: Agent.update(ref, &%{&1 | languages: set})
      set
    end
  end

  defp translate_batch!(opts, texts, target) do
    batch_size = opts[:batch_size] || @default_batch_size
    beam_size = opts[:beam_size] || @default_beam_size
    max_len = opts[:max_length] || @default_max_length

    texts
    |> Enum.chunk_every(batch_size)
    |> Enum.flat_map(fn chunk ->
      body = %{
        "texts" => chunk,
        "target" => target,
        "beamSize" => beam_size,
        "maxLength" => max_len
      }

      data = sidecar_request!(opts, :post, "/translate", body, 0)
      data["translations"] || []
    end)
  end

  defp sidecar_request!(opts, method, path, body, attempt) do
    base =
      String.trim_trailing(
        opts[:base_url] || System.get_env("MADLAD_BASE_URL") || @default_base_url,
        "/"
      )

    api_key = opts[:api_key] || System.get_env("MADLAD_API_KEY")
    timeout = opts[:timeout_ms] || @default_timeout_ms

    headers =
      if(body != nil, do: [{"content-type", "application/json"}], else: []) ++
        if api_key not in [nil, ""], do: [{"authorization", "Bearer #{api_key}"}], else: []

    args =
      [
        method: method,
        url: base <> path,
        headers: headers,
        redirect: false,
        retry: false,
        receive_timeout: timeout,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        Jason.decode!(to_string(resp.body))

      {:ok, resp} when resp.status in [502, 503, 504] and attempt < @max_retries ->
        ms = 500 * Integer.pow(2, attempt + 1)
        if opts[:sleep_fn], do: opts[:sleep_fn].(ms), else: Process.sleep(ms)
        sidecar_request!(opts, method, path, body, attempt + 1)

      {:ok, resp} when resp.status in [502, 503, 504] ->
        raise "MADLAD sidecar at #{base} did not answer #{path}"

      {:ok, resp} ->
        raise "MADLAD sidecar #{path} error (#{resp.status}): #{to_string(resp.body)}"

      {:error, _reason} when attempt < @max_retries ->
        ms = 500 * Integer.pow(2, attempt + 1)
        if opts[:sleep_fn], do: opts[:sleep_fn].(ms), else: Process.sleep(ms)
        sidecar_request!(opts, method, path, body, attempt + 1)

      {:error, _reason} ->
        raise "MADLAD sidecar at #{base} did not answer #{path}"
    end
  end
end

defmodule Molecule.AiVectorStore.Pinecone do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-vector-store-pinecone`.
  """
  @behaviour Molecule.AiVectorStore
  use Agent
  alias Molecule.AiMedia.Helpers

  @default_base_url "https://api.pinecone.io"
  @api_version "2026-04"
  @upsert_batch_size 100

  def name, do: "pinecone"

  def start_link(opts \\ []) do
    api_key = opts[:api_key] || System.get_env("PINECONE_API_KEY")

    if api_key in [nil, ""] do
      raise "PINECONE_API_KEY is required for Pinecone vector store."
    end

    cfg = %{
      api_key: api_key,
      base_url:
        String.trim_trailing(
          opts[:base_url] || System.get_env("PINECONE_BASE_URL") || @default_base_url,
          "/"
        ),
      data_url: opts[:data_url] || System.get_env("PINECONE_DATA_URL"),
      cloud: opts[:cloud] || "aws",
      region: opts[:region] || "us-east-1",
      index_prefix: Keyword.get(opts, :index_prefix, "mol-"),
      default_metric: opts[:default_metric] || "cosine",
      wait_until_ready: Keyword.get(opts, :wait_until_ready, true),
      plug: opts[:plug],
      sleep_fn: opts[:sleep_fn]
    }

    Agent.start_link(fn -> %{cfg: cfg, indexes: %{}} end)
  end

  def to_pinecone_metric("inner_product"), do: "dotproduct"
  def to_pinecone_metric(other), do: other

  def from_pinecone_metric("dotproduct"), do: "inner_product"
  def from_pinecone_metric(other), do: other

  def build_filter(nil), do: nil
  def build_filter([]), do: nil

  def build_filter(filters) when is_list(filters) do
    mapped =
      Enum.map(filters, fn f ->
        op =
          case f["operator"] || f[:operator] do
            "eq" -> "$eq"
            "ne" -> "$ne"
            "gt" -> "$gt"
            "gte" -> "$gte"
            "lt" -> "$lt"
            "lte" -> "$lte"
            "in" -> "$in"
            other -> "$" <> to_string(other)
          end

        %{to_string(f["field"] || f[:field]) => %{op => f["value"] || f[:value]}}
      end)

    case mapped do
      [single] -> single
      many -> %{"$and" => many}
    end
  end

  def normalize_score(score, "euclidean"), do: 1.0 / (1.0 + score)
  def normalize_score(score, _metric), do: score

  @impl true
  def create_collection(ref, params) do
    cfg = get_cfg(ref)
    idx_name = cfg.index_prefix <> params["name"]
    metric = to_pinecone_metric(params["metric"] || cfg.default_metric)

    body = %{
      "name" => idx_name,
      "dimension" => params["dimension"],
      "metric" => metric,
      "spec" => %{"serverless" => %{"cloud" => cfg.cloud, "region" => cfg.region}}
    }

    request_json!(cfg, :post, cfg.base_url <> "/indexes", body)

    if cfg.wait_until_ready do
      wait_for_ready!(ref, cfg, idx_name, 0)
    end

    :ok
  end

  defp wait_for_ready!(ref, cfg, idx_name, attempt) do
    info = request_json!(cfg, :get, cfg.base_url <> "/indexes/#{URI.encode(idx_name)}", nil)
    status = info["status"] || %{}
    state = status["state"]

    cond do
      status["ready"] == true ->
        cache_index(ref, idx_name, info)
        :ok

      state in ["Failed", "Terminated", "InitializationFailed"] ->
        raise "Pinecone index #{idx_name} failed to initialize (state: #{state})."

      attempt >= 60 ->
        raise "Timed out waiting for Pinecone index #{idx_name} to become ready."

      true ->
        if cfg.sleep_fn, do: cfg.sleep_fn.(500), else: Process.sleep(500)
        wait_for_ready!(ref, cfg, idx_name, attempt + 1)
    end
  end

  @impl true
  def delete_collection(ref, name) do
    cfg = get_cfg(ref)
    idx_name = cfg.index_prefix <> name
    request_json!(cfg, :delete, cfg.base_url <> "/indexes/#{URI.encode(idx_name)}", nil)
    Agent.update(ref, &%{&1 | indexes: Map.delete(&1.indexes, idx_name)})
    :ok
  end

  @impl true
  def list_collections(ref) do
    cfg = get_cfg(ref)
    data = request_json!(cfg, :get, cfg.base_url <> "/indexes", nil)

    (data["indexes"] || [])
    |> Enum.map(& &1["name"])
    |> Enum.filter(&(is_binary(&1) and String.starts_with?(&1, cfg.index_prefix)))
    |> Enum.map(&String.replace_prefix(&1, cfg.index_prefix, ""))
    |> Enum.sort()
  end

  @impl true
  def upsert(ref, params) do
    records = params["records"] || []

    if records == [] do
      :ok
    else
      {cfg, data_origin, _metric} = resolve_data_plane!(ref, params["collection"])

      records
      |> Enum.chunk_every(@upsert_batch_size)
      |> Enum.each(fn chunk ->
        vectors =
          Enum.map(chunk, fn rec ->
            meta = Map.merge(%{}, rec["metadata"] || %{})

            meta =
              if not is_nil(rec["content"]),
                do: Map.put(meta, "_content", rec["content"]),
                else: meta

            %{
              "id" => rec["id"],
              "values" => rec["embedding"],
              "metadata" => meta
            }
          end)

        request_json!(cfg, :post, data_origin <> "/vectors/upsert", %{"vectors" => vectors})
      end)

      :ok
    end
  end

  @impl true
  def query(ref, params) do
    {cfg, data_origin, metric} = resolve_data_plane!(ref, params["collection"])
    filter = build_filter(params["filter"])

    body =
      %{
        "vector" => params["embedding"],
        "topK" => params["topK"] || 10,
        "includeMetadata" => true,
        "includeValues" => true
      }
      |> then(&if(filter, do: Map.put(&1, "filter", filter), else: &1))

    data = request_json!(cfg, :post, data_origin <> "/query", body)
    min_score = params["minScore"]

    (data["matches"] || [])
    |> Enum.map(fn m ->
      score = normalize_score(m["score"] || 0.0, metric)
      {content, meta} = extract_content(m["metadata"])

      record =
        %{"id" => m["id"], "embedding" => m["values"] || []}
        |> then(&if(content != nil, do: Map.put(&1, "content", content), else: &1))
        |> then(&if(meta != nil, do: Map.put(&1, "metadata", meta), else: &1))

      %{"record" => record, "score" => score}
    end)
    |> Enum.filter(fn r -> is_nil(min_score) or r["score"] >= min_score end)
  end

  @impl true
  def fetch(ref, params) do
    ids = params["ids"] || []

    if ids == [] do
      []
    else
      {cfg, data_origin, _metric} = resolve_data_plane!(ref, params["collection"])
      qs = Enum.map_join(ids, "&", fn id -> "ids=#{URI.encode_www_form(id)}" end)
      data = request_json!(cfg, :get, data_origin <> "/vectors/fetch?#{qs}", nil)
      map = data["vectors"] || data["records"] || %{}

      ids
      |> Enum.flat_map(fn id ->
        case Map.get(map, id) do
          nil ->
            []

          v ->
            {content, meta} = extract_content(v["metadata"])

            rec =
              %{"id" => v["id"] || id, "embedding" => v["values"] || []}
              |> then(&if(content != nil, do: Map.put(&1, "content", content), else: &1))
              |> then(&if(meta != nil, do: Map.put(&1, "metadata", meta), else: &1))

            [rec]
        end
      end)
    end
  end

  @impl true
  def delete(ref, params) do
    ids = params["ids"] || []

    if ids == [] do
      :ok
    else
      {cfg, data_origin, _metric} = resolve_data_plane!(ref, params["collection"])
      request_json!(cfg, :post, data_origin <> "/vectors/delete", %{"ids" => ids})
      :ok
    end
  end

  defp extract_content(nil), do: {nil, nil}

  defp extract_content(meta) when is_map(meta) do
    {content, rest} = Map.pop(meta, "_content")
    {content, if(map_size(rest) == 0, do: nil, else: rest)}
  end

  defp get_cfg(ref), do: Agent.get(ref, & &1.cfg)

  defp cache_index(ref, idx_name, info) do
    entry = %{
      host: info["host"],
      metric: from_pinecone_metric(info["metric"] || "cosine")
    }

    Agent.update(ref, &%{&1 | indexes: Map.put(&1.indexes, idx_name, entry)})
    entry
  end

  defp resolve_data_plane!(ref, collection) do
    %{cfg: cfg, indexes: indexes} = Agent.get(ref, & &1)
    idx_name = cfg.index_prefix <> collection

    entry =
      case Map.get(indexes, idx_name) do
        nil ->
          info = request_json!(cfg, :get, cfg.base_url <> "/indexes/#{URI.encode(idx_name)}", nil)
          cache_index(ref, idx_name, info)

        cached ->
          cached
      end

    origin =
      cond do
        cfg.data_url not in [nil, ""] ->
          String.trim_trailing(cfg.data_url, "/")

        is_binary(entry.host) and String.starts_with?(entry.host, "http") ->
          String.trim_trailing(entry.host, "/")

        is_binary(entry.host) and entry.host != "" ->
          "https://" <> entry.host

        true ->
          raise "Pinecone index #{idx_name} did not report a host."
      end

    {cfg, origin, entry.metric}
  end

  defp request_json!(cfg, method, url, body) do
    headers =
      [
        {"api-key", cfg.api_key},
        {"x-pinecone-api-version", @api_version}
      ] ++ if(body != nil, do: [{"content-type", "application/json"}], else: [])

    args =
      [
        method: method,
        url: url,
        headers: headers,
        redirect: false,
        retry: false,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        if(cfg.plug, do: [plug: cfg.plug], else: [])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        raw = to_string(resp.body)
        if raw == "", do: %{}, else: Jason.decode!(raw)

      {:ok, resp} ->
        raise "Pinecone API error (#{resp.status}): #{to_string(resp.body)}"

      {:error, reason} ->
        raise "Pinecone request failed: #{reason}"
    end
  end
end

defmodule Molecule.Ocr.TeleOcr do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ocr-teleocr`.
  """
  @behaviour Molecule.Ocr

  @default_model "StarDoc-AI/TeleOCR"
  @default_max_output_tokens 4096
  @system_prompt "You are a helpful assistant."
  @layout_image_size 1036
  @otsl_tokens ["<nl>", "<fcel>", "<ecel>", "<lcel>", "<ucel>", "<xcel>"]

  @prompts %{
    "text" => "Please output the text content from the image.",
    "table" => "This is the image of a table. Please output the table in OTSL format.",
    "formula" =>
      "Please write out the expression of the formula in the image using LaTeX format.",
    "code" => "The image contains a code snippet, please output the parsing result.",
    "layout" => "Analyze the image layout.",
    "distortedLayout" => "\nMulti-point Layout Segmentation Analysis.",
    "scientificFigure" =>
      "This is a scientific figure. Please extract the table implied by this figure."
  }

  defmodule TruncatedError do
    defexception [:message, :partial_text, :max_output_tokens]
  end

  defmodule ModelError do
    defexception [:message, :error_key]
  end

  def name, do: "teleocr"
  def default_model, do: @default_model
  def default_max_output_tokens, do: @default_max_output_tokens
  def system_prompt, do: @system_prompt
  def prompts, do: @prompts
  def layout_image_size, do: @layout_image_size
  def otsl_tokens, do: @otsl_tokens

  @impl true
  def recognize(opts, input, _options \\ %{}) do
    {mod, ref} = opts[:ai] || Molecule.AI.provider!()
    model = opts[:model] || System.get_env("TELEOCR_MODEL") || @default_model
    max_tokens = opts[:max_output_tokens] || @default_max_output_tokens
    bytes = input["data"]

    req = %{
      system: @system_prompt,
      messages: [
        %{
          role: "user",
          content: [
            %{type: "image", mediaType: input["mimeType"], data: Base.encode64(bytes)},
            %{type: "text", text: @prompts["text"]}
          ]
        }
      ],
      model: model,
      temperature: 0,
      maxTokens: max_tokens
    }

    {chunks, out_tokens} =
      mod.chat(ref, req)
      |> Enum.reduce({[], 0}, fn ev, {acc, max_out} ->
        type = ev[:type] || ev["type"]

        case type do
          "text" ->
            {[ev[:content] || ev["content"] || "" | acc], max_out}

          t when t in ["usage", "done"] ->
            u = ev[:usage] || ev["usage"] || %{}
            ot = u[:outputTokens] || u["outputTokens"] || 0
            {acc, max(max_out, ot)}

          "error" ->
            raise ModelError,
              message: "TeleOCR model error: #{ev[:message] || ev["message"] || "unknown error"}",
              error_key: ev[:errorKey] || ev["errorKey"]

          _ ->
            {acc, max_out}
        end
      end)

    text = chunks |> Enum.reverse() |> IO.iodata_to_binary() |> String.trim()

    if out_tokens >= max_tokens do
      raise TruncatedError,
        message:
          "TeleOCR output reached the #{max_tokens}-token limit; the transcription is truncated.",
        partial_text: text,
        max_output_tokens: max_tokens
    end

    %{"text" => text, "pages" => [%{"pageNumber" => 1, "text" => text}]}
  end

  def convert_otsl_to_html(otsl) when is_binary(otsl) do
    trimmed = String.trim(otsl)

    cond do
      trimmed == "" ->
        ""

      String.starts_with?(trimmed, "<table") and String.ends_with?(trimmed, "</table>") ->
        trimmed

      true ->
        token_re = ~r/(<nl>|<fcel>|<ecel>|<lcel>|<ucel>|<xcel>)/
        parts = Regex.split(token_re, trimmed, include_captures: true) |> Enum.reject(&(&1 == ""))
        token_set = MapSet.new(@otsl_tokens)
        tokens = Enum.filter(parts, &MapSet.member?(token_set, &1))

        if tokens == [] do
          ""
        else
          {rows, cell_texts} = build_otsl_grid(parts, token_set)
          max_cols = rows |> Enum.map(&length/1) |> Enum.max(fn -> 0 end)
          padded = Enum.map(rows, fn r -> r ++ List.duplicate("<ecel>", max_cols - length(r)) end)
          grid = padded |> Enum.map(&List.to_tuple/1) |> List.to_tuple()
          num_rows = tuple_size(grid)

          if num_rows == 0 or max_cols == 0 do
            ""
          else
            html_rows =
              for r <- 0..(num_rows - 1) do
                cells =
                  for c <- 0..(max_cols - 1) do
                    tok = elem(elem(grid, r), c)

                    if tok in ["<fcel>", "<ecel>"] do
                      col_span = 1 + count_right(grid, r, c + 1, max_cols)
                      row_span = 1 + count_down(grid, r + 1, c, num_rows)
                      raw_txt = Map.get(cell_texts, {r, c}, "")
                      escaped = escape_html(raw_txt)

                      attrs =
                        "" <>
                          if(row_span > 1, do: ~s( rowspan="#{row_span}"), else: "") <>
                          if(col_span > 1, do: ~s( colspan="#{col_span}"), else: "")

                      "<td#{attrs}>#{escaped}</td>"
                    else
                      nil
                    end
                  end
                  |> Enum.reject(&is_nil/1)

                "<tr>" <> Enum.join(cells, "") <> "</tr>"
              end

            "<table>" <> Enum.join(html_rows, "") <> "</table>"
          end
        end
    end
  end

  defp build_otsl_grid(parts, token_set) do
    {rows, cur_row, texts, _last_pos} =
      Enum.reduce(parts, {[], [], %{}, nil}, fn part, {rows, cur, texts, last} ->
        cond do
          part == "<nl>" ->
            {rows ++ [cur], [], texts, nil}

          MapSet.member?(token_set, part) ->
            r = length(rows)
            c = length(cur)
            {rows, cur ++ [part], texts, {r, c}}

          true ->
            case last do
              nil -> {rows, cur, texts, nil}
              pos -> {rows, cur, Map.update(texts, pos, part, &(&1 <> part)), pos}
            end
        end
      end)

    rows = if cur_row != [], do: rows ++ [cur_row], else: rows
    {rows, texts}
  end

  defp count_right(_grid, _r, c, max_c) when c >= max_c, do: 0

  defp count_right(grid, r, c, max_c) do
    if elem(elem(grid, r), c) in ["<lcel>", "<xcel>"] do
      1 + count_right(grid, r, c + 1, max_c)
    else
      0
    end
  end

  defp count_down(_grid, r, _c, max_r) when r >= max_r, do: 0

  defp count_down(grid, r, c, max_r) do
    if elem(elem(grid, r), c) in ["<ucel>", "<xcel>"] do
      1 + count_down(grid, r + 1, c, max_r)
    else
      0
    end
  end

  defp escape_html(s) do
    s
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
    |> String.replace("'", "&#x27;")
  end

  def format_formula(latex) when is_binary(latex) do
    inner =
      latex
      |> String.trim()
      |> String.replace_prefix("\\[", "")
      |> String.replace_suffix("\\]", "")
      |> String.trim()

    if String.starts_with?(inner, "$") and String.ends_with?(inner, "$") do
      inner
    else
      "$$#{inner}$$"
    end
  end
end

defmodule Molecule.Ocr.Tesseract do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ocr-tesseract`.
  """
  @behaviour Molecule.Ocr

  @lang_regex ~r/^[A-Za-z0-9_]+([+-][A-Za-z0-9_]+)*$/

  def name, do: "tesseract"

  def validate_language!(language) when is_binary(language) do
    if Regex.match?(@lang_regex, language) do
      language
    else
      raise "Invalid Tesseract language code: #{Jason.encode!(language)}. Use traineddata code(s) like \"eng\", \"eng+deu\" or \"chi_sim\" — letters, digits and underscores joined by \"+\" or \"-\", without path separators."
    end
  end

  def validate_language!(language) do
    raise "Invalid Tesseract language code: #{inspect(language)}. Use traineddata code(s) like \"eng\", \"eng+deu\" or \"chi_sim\" — letters, digits and underscores joined by \"+\" or \"-\", without path separators."
  end

  @impl true
  def recognize(opts, input, options \\ %{}) do
    lang = validate_language!(options["language"] || opts[:language] || "eng")

    res =
      cond do
        is_function(opts[:runner], 2) ->
          opts[:runner].(input, lang)

        true ->
          run_native_tesseract!(opts, input["data"], lang)
      end

    text = res["text"] || ""
    conf = res["confidence"]

    page =
      %{"pageNumber" => 1, "text" => text}
      |> then(&if(is_number(conf), do: Map.put(&1, "confidence", conf / 100.0), else: &1))

    %{"text" => text, "pages" => [page]}
  end

  @impl true
  def dispose(opts) do
    if is_function(opts[:on_dispose], 0) do
      try do
        opts[:on_dispose].()
      rescue
        _ -> :ok
      end
    end

    :ok
  end

  defp run_native_tesseract!(opts, bytes, lang) do
    tmp = Path.join(System.tmp_dir!(), "mol-tess-#{:erlang.unique_integer([:positive])}")
    in_path = tmp <> ".img"
    File.write!(in_path, bytes)

    try do
      args =
        [
          in_path,
          tmp,
          "--oem",
          "1",
          "--psm",
          "6",
          "-l",
          lang,
          "-c",
          "tessedit_create_txt=1",
          "-c",
          "tessedit_create_tsv=1"
        ] ++
          if(opts[:lang_path], do: ["--tessdata-dir", opts[:lang_path]], else: [])

      case System.cmd("tesseract", args, stderr_to_stdout: true) do
        {_, 0} ->
          text = File.read!(tmp <> ".txt")
          conf = parse_tsv_confidence(File.read!(tmp <> ".tsv"))
          %{"text" => text, "confidence" => conf}

        {out, code} ->
          raise "Tesseract exited with code #{code}: #{out}"
      end
    after
      File.rm(in_path)
      File.rm(tmp <> ".txt")
      File.rm(tmp <> ".tsv")
    end
  end

  def parse_tsv_confidence(tsv) when is_binary(tsv) do
    scores =
      tsv
      |> String.split("\n", trim: true)
      |> Enum.drop(1)
      |> Enum.flat_map(fn line ->
        cols = String.split(line, "\t")

        case {Enum.at(cols, 0), Enum.at(cols, 10)} do
          {"5", conf_s} when is_binary(conf_s) ->
            case Float.parse(String.trim(conf_s)) do
              {c, _} when c >= 0 -> [c]
              _ -> []
            end

          _ ->
            []
        end
      end)

    if scores == [], do: nil, else: Enum.sum(scores) / length(scores)
  end
end

defmodule Molecule.Ocr.Textract do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ocr-textract`.
  Uses AWS JSON 1.1 (`Textract.DetectDocumentText`) with SigV4 (`textract` service).
  """
  @behaviour Molecule.Ocr

  @allowed_mimes MapSet.new(["image/png", "image/jpeg", "image/jpg"])
  @max_bytes 5 * 1024 * 1024

  def name, do: "textract"

  def resolve_region(opts \\ []) do
    opts[:region] ||
      System.get_env("AWS_TEXTRACT_REGION") ||
      System.get_env("AWS_REGION") ||
      "us-east-1"
  end

  @impl true
  def recognize(opts, input, _options \\ %{}) do
    mime = input["mimeType"]

    if not MapSet.member?(@allowed_mimes, mime) do
      raise "AWS Textract accepts PNG or JPEG images only, got #{Jason.encode!(mime)}. Convert the image first (TIFF/BMP/PDF need the asynchronous Textract APIs, which this bond does not cover)."
    end

    bytes = input["data"]
    size = byte_size(bytes)

    if size > @max_bytes do
      mb = :erlang.float_to_binary(size / (1024 * 1024), decimals: 1)

      raise "AWS Textract accepts documents up to 5 MB, got #{mb} MB. Downscale or re-encode the image before recognizing."
    end

    try do
      ak = opts[:access_key_id] || System.get_env("AWS_ACCESS_KEY_ID")
      sk = opts[:secret_access_key] || System.get_env("AWS_SECRET_ACCESS_KEY")
      st = opts[:session_token] || System.get_env("AWS_SESSION_TOKEN")
      region = resolve_region(opts)

      if ak in [nil, ""] or sk in [nil, ""] do
        raise "AWS credentials (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY) are required for AWS Textract."
      end

      endpoint =
        opts[:endpoint] || System.get_env("AWS_TEXTRACT_ENDPOINT") ||
          "https://textract.#{region}.amazonaws.com/"

      sig_opts =
        [access_key_id: ak, secret_access_key: sk, region: region, service: :textract] ++
          if(st not in [nil, ""], do: [token: st], else: [])

      args =
        [
          method: :post,
          url: endpoint,
          headers: [
            {"content-type", "application/x-amz-json-1.1"},
            {"x-amz-target", "Textract.DetectDocumentText"}
          ],
          body: Jason.encode!(%{"Document" => %{"Bytes" => Base.encode64(bytes)}}),
          aws_sigv4: sig_opts,
          redirect: false,
          retry: false,
          decode_body: false
        ] ++ Keyword.take(opts, [:plug])

      resp = Req.request!(Molecule.Services.connection(args))

      if resp.status not in 200..299 do
        raise "AWS Textract API error (#{resp.status}): #{to_string(resp.body)}"
      end

      data = Jason.decode!(to_string(resp.body))
      lines = Enum.filter(data["Blocks"] || [], &(&1["BlockType"] == "LINE"))
      text = Enum.map_join(lines, "\n", &(&1["Text"] || ""))

      confs =
        lines
        |> Enum.map(& &1["Confidence"])
        |> Enum.filter(&is_number/1)

      page =
        %{"pageNumber" => 1, "text" => text}
        |> then(
          &if(confs != [],
            do: Map.put(&1, "confidence", Enum.sum(confs) / length(confs) / 100.0),
            else: &1
          )
        )

      %{"text" => text, "pages" => [page]}
    rescue
      e ->
        Molecule.Analytics.track_bond_failure(%{
          bond: "ocr-textract",
          operation: "recognize",
          error: e
        })

        reraise e, __STACKTRACE__
    end
  end
end
