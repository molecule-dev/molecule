defmodule Molecule.Hosted.Error do
  defexception [:message, :status, :error_key, :retry_after_seconds]
end

defmodule Molecule.Hosted do
  @moduledoc "Authenticated Molecule services transport with restricted plaintext targets."
  alias Molecule.Hosted.Error
  @default "https://api.molecule.dev/api/v1/services"
  @external_resource Path.expand("../priv/hosted-hints.json", __DIR__)
  @hints @external_resource
         |> File.read!()
         |> Jason.decode!()
         |> Map.new(fn {service, hints} ->
           {service, Map.new(hints, fn {k, v} -> {String.to_integer(k), v} end)}
         end)
  def hints(service), do: Map.fetch!(@hints, service)

  def invalid(message),
    do:
      raise(Error, status: 400, error_key: "hostedServices.error.invalidInput", message: message)

  def upstream(message),
    do:
      raise(Error,
        status: 502,
        error_key: "hostedServices.error.upstreamFailed",
        message: message
      )

  def url(opts) do
    raw = opts[:services_url] || System.get_env("MOLECULE_SERVICES_URL") || @default
    url = String.trim_trailing(raw, "/")

    case URI.new(url) do
      {:ok, %URI{host: host, scheme: scheme, userinfo: nil}}
      when is_binary(host) and host != "" and is_binary(scheme) ->
        unless scheme == "https" or (scheme == "http" and private?(String.downcase(host))) do
          raise ArgumentError,
                "MOLECULE_SERVICES_URL \"#{raw}\" must use https: the project API key is sent as a Bearer token on every request and must not cross the public internet in cleartext. Point it at #{@default} or a private https endpoint; only loopback and private-network (RFC 1918 / *.docker.internal) http is allowed, for a local services instance or an in-sandbox app reaching its own platform."
        end

        url

      _ ->
        raise ArgumentError,
              "Invalid MOLECULE_SERVICES_URL \"#{raw}\" — it must be an absolute https URL (default #{@default})."
    end
  end

  def private?(host) do
    case :inet.parse_strict_address(String.to_charlist(host)) do
      {:ok, {prefix, _, _, _}} when prefix in [127, 10] -> true
      {:ok, {172, b, _, _}} when b in 16..31 -> true
      {:ok, {192, 168, _, _}} -> true
      _ -> host in ["localhost", "::1"] or String.ends_with?(host, ".docker.internal")
    end
  end

  def post(opts, path, body, hints) do
    endpoint = url(opts) <> "/" <> path
    key = opts[:api_key] || System.get_env("MOLECULE_API_KEY")

    if key in [nil, ""],
      do:
        raise(Error,
          status: 401,
          error_key: "hostedServices.error.tokenInvalid",
          message:
            "MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env."
        )

    args =
      [
        method: :post,
        url: endpoint,
        json: body,
        auth: {:bearer, key},
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:timeout_ms] || 30_000
      ] ++ Keyword.take(opts, [:plug])

    %{status: status, body: text} = Req.request!(args)

    case Jason.decode(if(text == "", do: "{}", else: text)) do
      {:ok, data} when status in 200..299 ->
        data

      {:ok, data} ->
        hint = if hints[status], do: " " <> hints[status], else: ""

        raise Error,
          status: status,
          error_key: data["errorKey"],
          message: "molecule.dev #{path} failed (#{status}): #{data["error"] || "error"}#{hint}"

      _ ->
        raise Error,
          status: status,
          message: "molecule.dev returned #{status} with a non-JSON body."
    end
  end
end

defmodule Molecule.AiDecisions.Hosted do
  @behaviour Molecule.AiDecisions
  alias Molecule.Hosted

  @hints Hosted.hints("ai-decisions")
  def name, do: "molecule"
  @impl true
  def decide(opts, input) do
    count = map_size(input["questions"] || %{})

    if count == 0,
      do:
        raise(Hosted.Error,
          status: 400,
          error_key: "hostedServices.error.invalidInput",
          message: "\"questions\" must be a non-empty object keyed by question id."
        )

    if count > 10, do: too_large("#{count} questions is over the limit of 10. #{@hints[413]}")

    if is_binary(input["state"]) do
      size = div(byte_size(:unicode.characters_to_binary(input["state"], :utf8, :utf16)), 2)
      if size > 100_000, do: too_large("The state is #{size} characters; the limit is 100000.")
    end

    Hosted.post(
      opts,
      "ai-decisions/decide",
      Map.take(input, ~w(state questions images minConfidence)),
      @hints
    )
  end

  defp too_large(msg),
    do:
      raise(Hosted.Error,
        status: 413,
        error_key: "hostedServices.error.inputTooLarge",
        message: msg
      )
end
