defmodule Molecule.AiEmbeddings.Gemini do
  @behaviour Molecule.AiEmbeddings
  alias Molecule.Hosted.AI

  @tasks %{
    "search" => "search result",
    "question-answering" => "question answering",
    "fact-checking" => "fact checking",
    "code-retrieval" => "code retrieval",
    "classification" => "classification",
    "clustering" => "clustering",
    "similarity" => "sentence similarity"
  }
  @codes ~w(INVALID_ARGUMENT FAILED_PRECONDITION RESOURCE_EXHAUSTED PERMISSION_DENIED UNAUTHENTICATED NOT_FOUND INTERNAL UNAVAILABLE DEADLINE_EXCEEDED CANCELLED DATA_LOSS UNIMPLEMENTED OUT_OF_RANGE ALREADY_EXISTS ABORTED UNKNOWN)
  @base "https://generativelanguage.googleapis.com/v1beta"
  defmodule Error do
    defexception [:message, :status, :code]
  end

  def name, do: "gemini"
  def modalities, do: ~w(text image audio video)
  def embedding_task?(name), do: Map.has_key?(@tasks, name)

  def apply_task_prefix(text, task, input) do
    cond do
      String.starts_with?(text, ["task: ", "title: "]) ->
        text

      input == "query" or task in ~w(classification clustering similarity) ->
        "task: #{Map.get(@tasks, task, "undefined")} | query: #{text}"

      true ->
        "title: none | text: " <> text
    end
  end

  defp prefix(opts, p, text) do
    if opts[:apply_prefixes] === false,
      do: text,
      else:
        apply_task_prefix(
          text,
          p["task"] || opts[:task] || "search",
          p["inputType"] || "document"
        )
  end

  @impl true
  def embed(opts, p) do
    p = Map.new(p, fn {k, v} -> {to_string(k), v} end)
    run(opts, p, Enum.map(List.wrap(p["input"]), fn text -> [%{text: prefix(opts, p, text)}] end))
  end

  @impl true
  def embed_query(opts, text),
    do: hd(embed(opts, %{"input" => text, "inputType" => "query"})["embeddings"])

  @impl true
  def embed_documents(opts, texts), do: embed(opts, %{"input" => texts})["embeddings"]
  @impl true
  def embed_content(opts, p) do
    rows =
      for input <- p["inputs"] do
        text =
          String.replace(input["text"] || "", ~r/\s*<\|(image|audio|video)\|>/u, "")
          |> String.trim()

        media =
          for kind <- ~w(image audio video),
              Map.has_key?(input, kind),
              do: part(input[kind], kind)

        cond do
          text != "" ->
            [%{text: prefix(opts, p, text)} | media]

          media != [] ->
            media

          true ->
            raise ArgumentError,
                  "Gemini embeddings: an embedContent input needs text, image, audio or video"
        end
      end

    run(opts, p, rows)
  end

  defp part(%{"data" => data, "mimeType" => mime}, _) do
    case data do
      uri when is_binary(uri) ->
        %{file_data: %{mime_type: mime, file_uri: uri}}

      {:bytes, bytes} ->
        %{inline_data: %{mime_type: mime, data: Base.encode64(bytes)}}

      bytes when is_list(bytes) ->
        %{inline_data: %{mime_type: mime, data: Base.encode64(:binary.list_to_bin(bytes))}}
    end
  end

  defp part(_, kind) do
    example = %{"image" => "image/png", "audio" => "audio/wav", "video" => "video/mp4"}[kind]

    raise ArgumentError,
          "Gemini embeddings need the #{kind}'s MIME type — pass { data, mimeType } (e.g. { data: bytes, mimeType: '#{example}' })."
  end

  defp fail(status, code \\ nil, message \\ "Gemini request failed.") do
    suffix = if code, do: " " <> code, else: ""

    raise Error,
      status: status,
      code: code,
      message: "Gemini Embeddings API error (HTTP #{status}#{suffix}): #{message}"
  end

  defp endpoint(opts) do
    base =
      String.trim_trailing(opts[:base_url] || System.get_env("GOOGLE_AI_BASE_URL") || @base, "/")

    host =
      case URI.new(base) do
        {:ok, %URI{scheme: scheme, host: host, userinfo: nil, query: nil, fragment: nil}}
        when scheme in ~w(http https) and is_binary(host) and host != "" ->
          host

        _ ->
          raise ArgumentError, "An HTTP(S) base URL without credentials or a query is required"
      end

    key =
      opts[:api_key] || System.get_env("GOOGLE_AI_API_KEY") || System.get_env("GEMINI_API_KEY") ||
        ""

    if key == "" and String.downcase(host) == "generativelanguage.googleapis.com" do
      name = "GOOGLE_AI_API_KEY"

      definition =
        Molecule.Secrets.definition(name) ||
          Enum.find(
            Molecule.Secrets.declarations("@molecule/api-ai-embeddings-gemini"),
            &(&1["key"] == name)
          )

      raise ArgumentError,
            Molecule.Secrets.not_configured(name, "Gemini embeddings", definition)["message"]
    end

    {base, if(key == "", do: [], else: [{"x-goog-api-key", key}])}
  end

  defp run(opts, p, rows) do
    model = p["model"] || opts[:default_model] || "gemini-embedding-2"

    {vectors, usage} =
      if rows == [] do
        {[], 0}
      else
        dim = p["dimensions"] || opts[:dimensions]

        unless is_nil(dim) or dim in 128..3072,
          do:
            raise(
              ArgumentError,
              "Gemini embeddings: dimensions must be an integer from 128 to 3072 (got #{dim})"
            )

        {base, headers} = endpoint(opts)
        url = base <> "/models/" <> Molecule.Lookup.segment(model) <> ":batchEmbedContents"

        size =
          case opts[:max_batch_size] do
            n when is_number(n) and n >= 1 -> floor(n)
            _ -> 100
          end

        rows
        |> Enum.chunk_every(size)
        |> Enum.map_reduce(0, fn chunk, total ->
          reqs =
            for parts <- chunk do
              req = %{model: "models/" <> model, content: %{parts: parts}}
              if dim, do: Map.put(req, :output_dimensionality, dim), else: req
            end

          args =
            [
              url: url,
              method: :post,
              json: %{requests: reqs},
              headers: headers,
              redirect: false,
              retry: false,
              receive_timeout: 60000,
              decode_body: false,
              into: &AI.stream/2
            ] ++ Keyword.take(opts, [:plug])

          data =
            args
            |> Molecule.Services.connection()
            |> Req.new()
            |> Req.Request.put_private(:limit, 8_388_608)
            |> post(0)

          entries = data["embeddings"]

          unless is_list(entries) and length(entries) == length(reqs),
            do: fail(200, nil, "Embedding response count did not match the request.")

          result =
            for entry <- entries do
              vector = if is_map(entry), do: entry["values"]

              unless is_list(vector) and vector != [] and Enum.all?(vector, &is_number/1),
                do: fail(200, nil, "Embedding response contained an invalid dense vector.")

              vector
            end

          tokens = data["usageMetadata"]["promptTokenCount"]
          {result, total + if(is_integer(tokens) and tokens >= 0, do: tokens, else: 0)}
        end)
      end

    %{
      "embeddings" => Enum.concat(vectors),
      "model" => model,
      "usage" => %{"promptTokens" => usage, "totalTokens" => usage}
    }
  end

  defp post(request, attempt) do
    case Req.request(request) do
      {:ok, %{status: status} = resp} when status in [429, 500, 503] and attempt < 3 ->
        header = List.first(Req.Response.get_header(resp, "retry-after"))

        delay =
          case Molecule.Config.number(header) do
            n when is_number(n) and n >= 0 and header != "" -> min(floor(n), 60)
            _ -> min(AI.retry(header) || Integer.pow(2, attempt), 60)
          end

        Process.sleep(delay * 1000)
        post(request, attempt + 1)

      {:ok, %{status: status, body: body}} ->
        data =
          case AI.decode(body) do
            {:ok, map} when is_map(map) -> map
            _ -> nil
          end

        if status not in 200..299 do
          code = if is_map(data["error"]), do: data["error"]["status"]
          fail(status, if(code in @codes, do: code))
        end

        data || fail(502)

      _ ->
        fail(502)
    end
  end
end
