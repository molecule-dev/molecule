defmodule Molecule.Hosted.AI do
  @moduledoc "Bounded, authenticated requests to the hosted language services."
  alias Molecule.Hosted
  alias Molecule.Hosted.Error

  @keys ~w(hostedServices.error.invalidInput hostedServices.error.inputTooLarge hostedServices.error.tokenInvalid hostedServices.error.invalidResponse broker.error.budgetExceeded broker.error.rateLimited broker.error.disabled broker.error.scopeInsufficient)
  def units(text), do: div(byte_size(:unicode.characters_to_binary(text, :utf8, :utf16)), 2)

  def fail(status, key, message),
    do: raise(Error, status: status, error_key: key, message: message)

  def prepare(opts, service) do
    url =
      String.trim_trailing(
        opts[:services_url] || System.get_env("MOLECULE_SERVICES_URL") ||
          "https://api.molecule.dev/api/v1/services",
        "/"
      )

    case URI.new(url) do
      {:ok, %URI{scheme: s, host: h} = u} when is_binary(h) and h != "" and is_binary(s) ->
        if u.userinfo || u.query || u.fragment,
          do:
            raise(ArgumentError, "An HTTP(S) base URL without credentials or a query is required")

        unless s == "https" or (s == "http" and Hosted.private?(String.downcase(h))),
          do:
            raise(
              ArgumentError,
              "MOLECULE_SERVICES_URL requires HTTPS or a private HTTP endpoint."
            )

      _ ->
        raise ArgumentError, "MOLECULE_SERVICES_URL must be an absolute HTTPS URL."
    end

    key = opts[:api_key] || System.get_env("MOLECULE_API_KEY")

    if key in [nil, ""],
      do:
        fail(
          401,
          "hostedServices.error.tokenInvalid",
          "Set MOLECULE_API_KEY to use hosted #{service}."
        )

    {url, key, opts, service}
  end

  def service_error_key(key), do: if(key in @keys, do: key)
  def retry(nil), do: nil

  def retry(value) do
    case Float.parse(String.trim(value)) do
      {n, ""} when n >= 0 ->
        ceil(n)

      _ ->
        case :httpd_util.convert_request_date(String.to_charlist(value)) do
          :bad_date ->
            nil

          dt ->
            max(
              0,
              :calendar.datetime_to_gregorian_seconds(dt) -
                :calendar.datetime_to_gregorian_seconds(:calendar.universal_time())
            )
        end
    end
  rescue
    _ -> nil
  end

  defp stream({:data, chunk}, {req, resp}) do
    max = if resp.status in 200..299, do: req.private[:limit], else: 8192

    case resp.body do
      {size, parts} when size + byte_size(chunk) <= max ->
        {:cont, {req, %{resp | body: {size + byte_size(chunk), [chunk | parts]}}}}

      "" when byte_size(chunk) <= max ->
        {:cont, {req, %{resp | body: {byte_size(chunk), [chunk]}}}}

      _ ->
        {:halt, {req, %{resp | body: :oversize}}}
    end
  end

  defp decode({_, parts}), do: Jason.decode(Enum.reverse(parts))
  defp decode(_), do: :error

  def post({url, key, opts, service}, op, body, max) do
    fallback = fn code -> "The hosted #{service} service returned HTTP #{code}." end

    request =
      Req.new(
        [
          method: :post,
          url: "#{url}/#{service}/#{op}",
          auth: {:bearer, key},
          json: body,
          compressed: false,
          retry: false,
          redirect: false,
          decode_body: false,
          receive_timeout: opts[:timeout_ms] || 60_000,
          into: &stream/2
        ] ++ Keyword.take(opts, [:plug])
      )
      |> Req.Request.put_private(:limit, max)

    case Req.request(request) do
      {:error, _} ->
        fail(502, nil, fallback.(502))

      {:ok, %{status: status, body: raw}} when status in 200..299 ->
        case decode(raw) do
          {:ok, data} when is_map(data) -> data
          {:ok, _} -> Hosted.upstream("The hosted #{service} response must be an object.")
          _ -> fail(502, nil, fallback.(502))
        end

      {:ok, %{status: status, body: raw} = resp} ->
        data =
          case decode(raw) do
            {:ok, m} when is_map(m) -> m
            _ -> %{}
          end

        extra =
          if service != "summarization",
            do: "broker.error.capacityPaused",
            else: "hostedServices.error.allowance"

        code = Enum.find([data["errorKey"], data["code"]], &(&1 in [extra | @keys]))

        hints =
          case service do
            "pdf" -> "document-text"
            "ocr" -> "ocr"
            _ -> "ai-" <> service
          end

        message = Hosted.hints(hints)[status] || fallback.(status)

        raise Error,
          status: status,
          error_key: code,
          message: message,
          retry_after_seconds: retry(List.first(Req.Response.get_header(resp, "retry-after")))
    end
  end
end

defmodule Molecule.AiEmbeddings.Hosted do
  @behaviour Molecule.AiEmbeddings
  alias Molecule.Hosted.AI
  def name, do: "molecule"
  def limits, do: %{maxInputs: 256, maxCharsPerInput: 32000, maxTotalChars: 400_000}

  def batch_inputs(inputs) do
    Enum.chunk_while(
      inputs,
      {0, 0, []},
      fn text, {n, count, batch} ->
        size = AI.units(text)

        if size > 32000,
          do:
            AI.fail(
              413,
              "hostedServices.error.inputTooLarge",
              "One input is #{size} characters; the hosted service accepts at most 32000 per input. Split long documents into chunks before embedding."
            )

        if n >= 256 or count + size > 400_000,
          do: {:cont, Enum.reverse(batch), {1, size, [text]}},
          else: {:cont, {n + 1, count + size, [text | batch]}}
      end,
      fn
        {0, _, _} = acc -> {:cont, acc}
        {_, _, batch} = acc -> {:cont, Enum.reverse(batch), acc}
      end
    )
  end

  defp tokens(n) when is_number(n) and n >= 0 and trunc(n) == n, do: trunc(n)
  defp tokens(_), do: 0
  @impl true
  def embed(opts, input) do
    ctx = AI.prepare(opts, "embeddings")
    model = input["model"] || opts[:default_model] || "text-embedding-3-small"
    dimensions = input["dimensions"] || opts[:dimensions]
    batches = batch_inputs(List.wrap(input["input"]))

    {vectors, last, prompt, total} =
      Enum.reduce(batches, {[], model, 0, 0}, fn batch, {acc, _, p, t} ->
        body = %{"input" => batch, "model" => model}
        body = if dimensions in [nil, 0], do: body, else: Map.put(body, "dimensions", dimensions)
        r = AI.post(ctx, "embed", body, 64_000_000)
        vectors = r["embeddings"]

        unless is_list(vectors) and length(vectors) == length(batch) and
                 Enum.all?(
                   vectors,
                   &(is_list(&1) and &1 != [] and Enum.all?(&1, fn n -> is_number(n) end))
                 ),
               do:
                 AI.fail(
                   502,
                   "hostedServices.error.invalidResponse",
                   "The hosted embeddings response contained invalid vectors."
                 )

        usage = if is_map(r["usage"]), do: r["usage"], else: %{}

        {[vectors | acc], if(is_binary(r["model"]), do: r["model"], else: model),
         p + tokens(usage["promptTokens"]), t + tokens(usage["totalTokens"])}
      end)

    %{
      "embeddings" => Enum.concat(Enum.reverse(vectors)),
      "model" => last,
      "usage" => %{"promptTokens" => prompt, "totalTokens" => total}
    }
  end

  @impl true
  def embed_query(opts, text), do: hd(embed_documents(opts, [text]))
  @impl true
  def embed_documents(opts, texts), do: embed(opts, %{"input" => texts})["embeddings"]
end

defmodule Molecule.AiSummarization.Hosted do
  @behaviour Molecule.AiSummarization
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"

  def limits,
    do: %{
      maxTextChars: 100_000,
      maxWords: 500,
      maxLength: 1000,
      maxSentences: 10,
      maxAttempts: 5,
      maxFocusChars: 2000
    }

  @impl true
  def summarize(opts, input) do
    text = input["text"]
    unless is_binary(text) and text != "", do: Hosted.invalid(~s("text" must be non-empty text.))
    size = AI.units(text)

    if size > 100_000,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The text is #{size} characters; the limit is 100000. " <>
            Hosted.hints("ai-summarization")[413]
        )

    for {k, max} <- [{"maxWords", 500}, {"maxLength", 1000}, {"sentences", 10}, {"attempts", 5}],
        Map.has_key?(input, k) do
      v = input[k]
      unless is_number(v) and trunc(v) == v, do: Hosted.invalid(~s("#{k}" must be an integer.))
      unless v >= 1 and v <= max, do: Hosted.invalid(~s("#{k}" must be between 1 and #{max}.))
    end

    if Map.has_key?(input, "focus") and
         not (is_binary(input["focus"]) and AI.units(input["focus"]) <= 2000),
       do: Hosted.invalid(~s("focus" must be text of up to 2000 characters.))

    if Map.has_key?(input, "format") and input["format"] not in ~w(paragraph bullets tldr),
      do: Hosted.invalid(~s("format" must be one of: paragraph, bullets, tldr.))

    body = Map.take(input, ~w(text maxLength maxWords sentences attempts format focus))
    data = AI.post(AI.prepare(opts, "summarization"), "summarize", body, 8_388_608)

    unless is_binary(data["summary"]),
      do:
        AI.fail(
          502,
          "hostedServices.error.invalidResponse",
          "The service returned no summary text."
        )

    data
  end
end
