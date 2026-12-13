defmodule Molecule.AiTranslation.Hosted do
  @behaviour Molecule.AiTranslation
  use Agent
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  @external_resource Path.expand("../priv/translation-languages.json", __DIR__)
  @languages @external_resource |> File.read!() |> Jason.decode!()
  def name, do: "molecule"

  def start_link(opts) do
    url = Hosted.url(opts) <> "/translation/translate"
    key = opts[:api_key] || System.get_env("MOLECULE_API_KEY")

    Agent.start_link(
      fn -> %{url: url, key: key, opts: opts, count: 0} end,
      Keyword.take(opts, [:name])
    )
  end

  @impl true
  def get_supported_languages(_, _), do: @languages
  @impl true
  def get_usage(pid),
    do: %{"characterCount" => Agent.get(pid, & &1.count), "characterLimit" => :infinity}

  @impl true
  def translate(pid, params) do
    %{url: url, key: key, opts: opts} = Agent.get(pid, & &1)

    if key in [nil, ""],
      do:
        AI.fail(
          nil,
          "aiTranslationMolecule.error.missingKey",
          "MOLECULE_API_KEY is not set — create a project key with `mlcl apikey create` and put it in .env."
        )

    data = Map.take(params, ~w(text targetLang))

    data =
      for k <- ~w(sourceLang protect context),
          params[k] not in [nil, "", []],
          into: data,
          do: {k, params[k]}

    args =
      [
        method: :post,
        url: url,
        json: data,
        auth: {:bearer, key},
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:timeout_ms] || 120_000
      ] ++ Keyword.take(opts, [:plug])

    %{status: status, body: body} = Req.request!(Molecule.Services.connection(args))

    unless status in 200..299 do
      err =
        case Jason.decode(body) do
          {:ok, m} when is_map(m) -> m
          _ -> %{}
        end

      message = err["error"] || if(body == "", do: "no details", else: String.slice(body, 0, 200))
      AI.fail(status, err["errorKey"], "molecule.dev translation error (#{status}): #{message}")
    end

    n = Enum.sum(Enum.map(List.wrap(params["text"]), &AI.units/1))
    Agent.update(pid, &%{&1 | count: &1.count + n})
    Jason.decode!(body)
  end
end

defmodule Molecule.Moderation.Classifier do
  @callback check(term(), String.t(), map() | nil) :: map()
  @callback check_image(term(), binary(), map() | nil) :: map()
end

defmodule Molecule.Moderation.Hosted do
  @behaviour Molecule.Moderation.Classifier
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"
  def limits, do: %{maxTextChars: 100_000, maxImageBytes: 4_194_304}

  defp pick(options) do
    data = Map.take(options || %{}, ["threshold"])

    if options["categories"] in [nil, []],
      do: data,
      else: Map.put(data, "categories", options["categories"])
  end

  @impl true
  def check(opts, content, options),
    do: request(opts, "check", Map.put(pick(options), "content", content))

  @impl true
  def check_image(opts, image, options) do
    if byte_size(image) > 4_194_304,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The image is #{byte_size(image)} bytes. " <> Hosted.hints("moderation")[413]
        )

    request(
      opts,
      "check-image",
      Map.merge(pick(options), %{
        "image" => Base.encode64(image),
        "mimeType" => options["mimeType"] || "image/jpeg"
      })
    )
  end

  @default "https://api.molecule.dev/api/v1/services"
  defp url(opts) do
    raw = opts[:services_url] || System.get_env("MOLECULE_SERVICES_URL") || @default
    url = String.trim_trailing(raw, "/")

    case URI.new(url) do
      {:ok, %URI{host: h, scheme: s} = u} when is_binary(h) and h != "" and is_binary(s) ->
        if u.userinfo || u.query || u.fragment,
          do:
            raise(
              ArgumentError,
              "MOLECULE_SERVICES_URL cannot include credentials, a query, or a fragment."
            )

        unless s == "https" or (s == "http" and Hosted.private?(String.downcase(h))),
          do:
            raise(
              ArgumentError,
              "MOLECULE_SERVICES_URL must use https: the project API key is sent as a Bearer token on every request and must not cross the public internet in cleartext. Point it at #{@default} or a private https endpoint; only loopback and private-network (RFC 1918 / *.docker.internal) http is allowed, for a local services instance or an in-sandbox app reaching its own platform."
            )

        url

      _ ->
        raise ArgumentError,
              "Invalid MOLECULE_SERVICES_URL. It must be an absolute https URL (default #{@default})."
    end
  end

  defp request(opts, operation, data) do
    url = url(opts) <> "/moderation/" <> operation
    key = opts[:api_key] || System.get_env("MOLECULE_API_KEY")

    if key in [nil, ""],
      do:
        AI.fail(
          401,
          "hostedServices.error.tokenInvalid",
          "MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env."
        )

    args =
      [
        url: url,
        method: :post,
        json: data,
        auth: {:bearer, key},
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:timeout_ms] || 30000
      ] ++ Keyword.take(opts, [:plug])

    case Req.request(Molecule.Services.connection(args)) do
      {:error, _} ->
        AI.fail(502, nil, "The hosted moderation request failed.")

      {:ok, resp} ->
        data =
          case Jason.decode(resp.body) do
            {:ok, m} when is_map(m) -> m
            _ -> nil
          end

        status = resp.status

        unless status in 200..299 do
          code = data["errorKey"] || data["code"]

          raise Hosted.Error,
            status: status,
            error_key: AI.service_error_key(code),
            message:
              Hosted.hints("moderation")[status] ||
                "The hosted moderation service returned HTTP #{status}.",
            retry_after_seconds:
              AI.retry(List.first(Req.Response.get_header(resp, "retry-after")))
        end

        unless data, do: AI.fail(502, nil, "The hosted moderation response must be an object.")

        unless is_boolean(data["flagged"]) and is_list(data["categories"]),
          do:
            AI.fail(
              502,
              "hostedServices.error.invalidResponse",
              "The service returned an invalid moderation result."
            )

        data
    end
  end
end
