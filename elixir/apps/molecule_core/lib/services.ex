defmodule Molecule.Services do
  @moduledoc "Dispatch stateless transports registered with their options."
  def call(type, fun, args) do
    {module, opts} = Molecule.Bond.fetch!(type)
    apply(module, fun, [opts | args])
  end

  def request(opts, args) do
    request = Keyword.merge([retry: false, redirect: false, receive_timeout: 10000], args)
    request = Keyword.merge(request, Keyword.take(opts, [:plug]))

    request =
      if String.starts_with?(request[:url] || "", "https://") do
        case URI.parse(System.get_env("HTTPS_PROXY", "")) do
          %URI{scheme: "http", host: host, port: port} when is_binary(host) ->
            tls =
              case System.get_env("SSL_CERT_FILE") do
                nil -> []
                file -> [cacertfile: String.to_charlist(file)]
              end

            Keyword.put(request, :connect_options,
              proxy: {:http, host, port, []},
              transport_opts: tls
            )

          _ ->
            request
        end
      else
        request
      end

    case Req.request(request) do
      {:ok, %{status: status, body: body}} when status in 200..299 -> {:ok, body}
      {:ok, %{status: status}} -> {:error, {:http, status}}
      {:error, _} -> {:error, :unavailable}
    end
  end

  def credential(opts, key) do
    case opts[:token] || System.get_env(key) do
      value when is_binary(value) and byte_size(value) > 0 -> {:ok, value}
      _ -> {:error, :unconfigured}
    end
  end
end

defmodule Molecule.Secrets do
  @callback get(keyword(), String.t()) :: String.t() | nil
  def get(key) when is_binary(key) do
    if Molecule.Bond.bonded?("secrets"),
      do: Molecule.Services.call("secrets", :get, [key]),
      else: System.get_env(key)
  end

  def get_many(keys), do: Map.new(keys, fn key -> {key, get(key)} end)
end

defmodule Molecule.Secrets.Env do
  defp parse(content) do
    for line <- String.split(content, "\n"),
        trimmed = String.trim(line),
        not String.starts_with?(trimmed, "#"),
        [key, value] <- [String.split(trimmed, "=", parts: 2)],
        key != "",
        into: %{} do
      {String.trim(key), unquote_value(String.trim(value))}
    end
  end

  defp unquote_value(<<quote, rest::binary>> = whole) when quote in [34, 39] do
    value =
      if String.ends_with?(rest, <<quote>>),
        do: binary_part(rest, 0, byte_size(rest) - 1),
        else: whole

    if quote == 34 do
      Regex.replace(~r/\\([nrt"\\])/, value, fn _, c ->
        Map.get(%{"n" => "\n", "r" => "\r", "t" => "\t"}, c, c)
      end)
    else
      value
    end
  end

  defp unquote_value(value), do: value
  @behaviour Molecule.Secrets
  @impl true
  def get(opts, key) do
    env = System.get_env(key)

    if is_nil(env) or opts[:override] == true do
      case File.read(Keyword.get(opts, :path, ".env")) do
        {:ok, content} ->
          Map.get(parse(content), key, env)

        {:error, :enoent} ->
          env

        {:error, reason} ->
          raise File.Error, reason: reason, action: "read", path: opts[:path] || ".env"
      end
    else
      env
    end
  end
end

defmodule Molecule.Secrets.Doppler do
  @behaviour Molecule.Secrets
  @impl true
  def get(opts, key) do
    params = Keyword.take(opts, [:project, :config]) ++ [format: "json"]

    with {:ok, token} <- Molecule.Services.credential(opts, "DOPPLER_TOKEN"),
         {:ok, values} when is_map(values) <-
           Molecule.Services.request(opts,
             url: "https://api.doppler.com/v3/configs/config/secrets/download",
             auth: {:bearer, token},
             params: params
           ) do
      Map.get(values, key)
    else
      _ -> if Keyword.get(opts, :fallback_to_env, true), do: System.get_env(key)
    end
  end
end

defmodule Molecule.Analytics do
  @callback track(keyword(), map()) :: :ok | {:error, term()}
  def track(event), do: Molecule.Services.call("analytics", :track, [event])
end

defmodule Molecule.Analytics.Mixpanel do
  @behaviour Molecule.Analytics
  @impl true
  def track(opts, %{name: name} = event) do
    with {:ok, token} <- Molecule.Services.credential(opts, "MIXPANEL_TOKEN") do
      props =
        Map.merge(Map.get(event, :properties, %{}), %{
          token: token,
          distinct_id: event[:userId] || event[:anonymousId]
        })

      case Molecule.Services.request(opts,
             method: :post,
             url: "https://api.mixpanel.com/track",
             json: [%{event: name, properties: props}]
           ) do
        {:ok, result} when result in [1, "1"] -> :ok
        {:ok, _} -> {:error, :rejected}
        error -> error
      end
    else
      {:error, :unconfigured} -> :ok
    end
  end
end

defmodule Molecule.Analytics.PostHog do
  @behaviour Molecule.Analytics
  @impl true
  def track(opts, %{name: name} = event) do
    with {:ok, token} <- Molecule.Services.credential(opts, "POSTHOG_API_KEY") do
      body = %{
        api_key: token,
        event: name,
        distinct_id: event[:userId] || event[:anonymousId],
        properties: Map.get(event, :properties, %{})
      }

      host = System.get_env("POSTHOG_HOST", "https://us.i.posthog.com")

      case Molecule.Services.request(opts,
             method: :post,
             url: String.trim_trailing(host, "/") <> "/capture/",
             json: body
           ) do
        {:ok, _} -> :ok
        error -> error
      end
    else
      {:error, :unconfigured} -> :ok
    end
  end
end

defmodule Molecule.Email do
  @callback deliver(keyword(), map()) :: {:ok, map()} | {:error, term()}
  def deliver(%{from: from, to: to, subject: subject, text: text} = message)
      when is_binary(text) do
    if Enum.all?([from, to, subject], fn field ->
         is_binary(field) and not String.contains?(field, ["\r", "\n"])
       end) do
      Molecule.Services.call("email", :deliver, [message])
    else
      {:error, :invalid_header}
    end
  end

  def accepted(to, id), do: {:ok, %{accepted: [to], rejected: [], messageId: id}}
end

defmodule Molecule.Email.SMTP do
  @behaviour Molecule.Email
  @impl true
  def deliver(opts, m) do
    data =
      "From: #{m.from}\r\nTo: #{m.to}\r\nSubject: #{m.subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n#{m.text}\r\n"

    case :gen_smtp_client.send_blocking({m.from, [m.to], data}, opts) do
      id when is_binary(id) -> Molecule.Email.accepted(m.to, id)
      _ -> {:error, :delivery_failed}
    end
  end
end

defmodule Molecule.Email.SendGrid do
  @behaviour Molecule.Email
  @impl true
  def deliver(opts, m) do
    data = %{
      from: %{email: m.from},
      personalizations: [%{to: [%{email: m.to}]}],
      subject: m.subject,
      content: [%{type: "text/plain", value: m.text}]
    }

    with {:ok, token} <- Molecule.Services.credential(opts, "SENDGRID_API_KEY"),
         {:ok, _} <-
           Molecule.Services.request(opts,
             method: :post,
             url: "https://api.sendgrid.com/v3/mail/send",
             auth: {:bearer, token},
             json: data
           ) do
      Molecule.Email.accepted(m.to, nil)
    end
  end
end

defmodule Molecule.Email.Mailgun do
  @behaviour Molecule.Email
  @impl true
  def deliver(opts, m) do
    domain = opts[:domain] || System.get_env("MAILGUN_DOMAIN")

    with {:ok, token} <- Molecule.Services.credential(opts, "MAILGUN_API_KEY"),
         true <- is_binary(domain) and Regex.match?(~r/^[a-z0-9.-]+$/i, domain),
         {:ok, %{"id" => id}} <-
           Molecule.Services.request(opts,
             method: :post,
             url: "https://api.mailgun.net/v3/#{domain}/messages",
             auth: {:basic, "api:" <> token},
             form: Map.take(m, [:from, :to, :subject, :text])
           ) do
      Molecule.Email.accepted(m.to, id)
    else
      false -> {:error, :unconfigured}
      {:ok, _} -> {:error, :invalid_response}
      error -> error
    end
  end
end
