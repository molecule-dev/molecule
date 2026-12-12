defmodule Molecule.OpenAI.Services do
  @moduledoc "Common configuration for the OpenAI embeddings and classifier transports."
  defmodule Error do
    defexception [:message, :status]
  end

  def fail(message, status \\ nil), do: raise(Error, message: message, status: status)

  def endpoint(opts, op) do
    base =
      String.trim_trailing(
        opts[:base_url] || System.get_env("OPENAI_BASE_URL") || "https://api.openai.com",
        "/"
      )

    case URI.new(base) do
      {:ok, %URI{scheme: scheme, host: h, userinfo: nil, query: nil, fragment: nil}}
      when scheme in ~w(https http) and is_binary(h) and h != "" ->
        url = if String.ends_with?(base, "/v1"), do: base, else: base <> "/v1"
        {url <> "/" <> op, h == "api.openai.com"}

      _ ->
        fail("An HTTP(S) base URL without credentials or a query is required")
    end
  end

  def key(opts), do: opts[:api_key] || System.get_env("OPENAI_API_KEY") || ""

  def args(opts, url, data, timeout) do
    auth =
      case key(opts) do
        "" -> []
        k -> [auth: {:bearer, k}]
      end

    Molecule.Services.connection(
      [
        method: :post,
        url: url,
        json: data,
        retry: false,
        redirect: false,
        compressed: false,
        decode_body: false,
        receive_timeout: timeout
      ] ++ auth ++ Keyword.take(opts, [:plug])
    )
  end
end

defmodule Molecule.AiEmbeddings.OpenAI do
  @behaviour Molecule.AiEmbeddings
  alias Molecule.OpenAI.Services, as: Vendor
  alias Molecule.Hosted.AI
  def name, do: "openai"
  @impl true
  def embed_query(opts, text), do: hd(embed_documents(opts, [text]))
  @impl true
  def embed_documents(opts, texts), do: embed(opts, %{"input" => texts})["embeddings"]
  @impl true
  def embed(opts, %{input: _} = params),
    do: embed(opts, Map.new(params, fn {k, v} -> {to_string(k), v} end))

  def embed(opts, params) do
    {url, official} = Vendor.endpoint(opts, "embeddings")
    max = opts[:max_batch_size] || 2048

    unless max in 1..9_007_199_254_740_991,
      do: Vendor.fail("OpenAI embedding batch size must be a positive integer")

    inputs = List.wrap(params["input"])

    if official and inputs != [] and Vendor.key(opts) == "",
      do: Vendor.fail("Set OPENAI_API_KEY to use OpenAI embeddings.")

    model = params["model"] || opts[:default_model] || "text-embedding-3-small"
    dimensions = params["dimensions"] || opts[:dimensions]

    {batches, last, prompt, total} =
      inputs
      |> Enum.chunk_every(max)
      |> Enum.reduce({[], model, 0, 0}, fn batch, {rows, _, prompt, total} ->
        body = %{"input" => batch, "model" => model, "encoding_format" => "float"}
        body = if is_nil(dimensions), do: body, else: Map.put(body, "dimensions", dimensions)

        req =
          Vendor.args(opts, url, body, 60000)
          |> Keyword.put(:into, &AI.stream/2)
          |> Req.new()
          |> Req.Request.put_private(:limit, 170_000_000)

        data = request(req, 0)
        vectors = ordered(data["data"], length(batch))
        usage = if is_map(data["usage"]), do: data["usage"], else: %{}

        {[vectors | rows], if(is_binary(data["model"]), do: data["model"], else: model),
         prompt + count(usage["prompt_tokens"]), total + count(usage["total_tokens"])}
      end)

    %{
      "embeddings" => Enum.concat(Enum.reverse(batches)),
      "model" => last,
      "usage" => %{"promptTokens" => prompt, "totalTokens" => total}
    }
  end

  defp count(n) when is_number(n) and trunc(n) == n and n >= 0, do: trunc(n)
  defp count(_), do: 0

  defp request(req, attempt) do
    case Req.request(req) do
      {:error, _} ->
        Vendor.fail("Vendor connection failed.")

      {:ok, %{status: status, body: body}} when status in 200..299 ->
        if body == :oversize, do: Vendor.fail("Vendor JSON response exceeded the size limit.")

        case AI.decode(body) do
          {:ok, m} when is_map(m) -> m
          {:ok, _} -> Vendor.fail("Embedding response was not a JSON object.")
          _ -> Vendor.fail("Vendor returned invalid JSON.")
        end

      {:ok, %{status: status} = resp} when status in [429, 503, 529] and attempt < 3 ->
        delay =
          AI.retry(List.first(Req.Response.get_header(resp, "retry-after"))) ||
            Integer.pow(2, attempt)

        Process.sleep(min(delay, 60) * 1000)
        request(req, attempt + 1)

      {:ok, %{status: status}} ->
        detail = if status == 429, do: "Vendor rate limit", else: "Vendor request failed"
        Vendor.fail("#{detail} (HTTP #{status}).", status)
    end
  end

  defp ordered(rows, n) do
    map =
      Enum.reduce(if(is_list(rows), do: rows, else: []), %{}, fn row, m ->
        index = is_map(row) && row["index"]

        unless is_number(index) and trunc(index) == index and index >= 0 and index < n and
                 not Map.has_key?(m, trunc(index)),
               do: Vendor.fail("OpenAI returned an invalid embedding index.")

        Map.put(m, trunc(index), row["embedding"])
      end)

    for i <- 0..(n - 1) do
      v = map[i]

      unless is_list(v) and v != [] and Enum.all?(v, &is_number/1),
        do: Vendor.fail("Embedding response contained an invalid dense vector.")

      v
    end
  end
end

defmodule Molecule.Moderation.OpenAI do
  @behaviour Molecule.Moderation.Classifier
  alias Molecule.OpenAI.Services, as: Vendor
  def name, do: "openai"
  @impl true
  def check(opts, content, options), do: moderate(opts, %{type: "text", text: content}, options)
  @impl true
  def check_image(opts, image, options) do
    mime = options["mimeType"] || "image/jpeg"

    moderate(
      opts,
      %{type: "image_url", image_url: %{url: "data:#{mime};base64," <> Base.encode64(image)}},
      options
    )
  end

  defp failed(code), do: Vendor.fail("OpenAI moderation request failed.", code)

  defp moderate(opts, input, options) do
    if Vendor.key(opts) == "", do: Vendor.fail("OPENAI_API_KEY is not set.", 401)
    data = %{model: opts[:model] || "omni-moderation-latest", input: [input]}

    case request(opts, data) do
      {:ok, %{status: status, body: body}} when status in 200..299 ->
        case Jason.decode(body, objects: :ordered_objects) do
          {:ok, v} when v not in [nil, false, "", 0] ->
            case is_map(v) && v["results"] do
              [entry | _] when is_map(entry) ->
                unless is_map(entry["category_scores"]) and is_map(entry["categories"]),
                  do: Vendor.fail("OpenAI moderation returned no scores.", status)

                to_moderation_result(entry, options)

              _ ->
                Vendor.fail("OpenAI moderation returned no result.", status)
            end

          _ ->
            failed(0)
        end

      {:ok, %{status: status}} ->
        failed(status)

      {:error, _} ->
        failed(0)
    end
  end

  defp request(opts, data) do
    {url, _} = Vendor.endpoint(opts, "moderations")
    Req.request(Vendor.args(opts, url, data, opts[:timeout_ms] || 30000))
  rescue
    _ in Vendor.Error -> {:error, :invalid}
  end

  def to_moderation_result(entry, options \\ %{}) do
    categories =
      for {key, score} <- entry["category_scores"],
          options["categories"] in [nil, []] or key in options["categories"] do
        unless is_number(score) and score >= 0 and score <= 1,
          do: Vendor.fail("The moderation response has an invalid category score.", 200)

        flagged =
          if is_nil(options["threshold"]),
            do: entry["categories"][key] == true,
            else: score >= options["threshold"]

        %{"category" => key, "score" => score, "flagged" => flagged}
      end

    %{
      "flagged" => Enum.any?(categories, & &1["flagged"]),
      "categories" => Enum.sort_by(categories, & &1["score"], :desc)
    }
  end
end
