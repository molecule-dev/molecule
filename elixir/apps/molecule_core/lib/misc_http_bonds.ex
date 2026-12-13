defmodule Molecule.ErrorTracking.Sentry do
  @moduledoc "Sentry error tracking provider using Sentry's native HTTP envelope/store wire protocol."

  @state_table :molecule_sentry_state

  defp ensure_table do
    if :ets.whereis(@state_table) == :undefined do
      try do
        :ets.new(@state_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  def reset(key \\ :default) do
    if :ets.whereis(@state_table) != :undefined, do: :ets.delete(@state_table, key)
    :ok
  end

  def parse_dsn(dsn) when is_binary(dsn) and dsn != "" do
    uri = URI.parse(dsn)

    with true <- uri.scheme in ["http", "https"],
         true <- is_binary(uri.host) and uri.host != "",
         true <- is_binary(uri.userinfo) and uri.userinfo != "",
         [pub_key | _] <- String.split(uri.userinfo, ":", parts: 2),
         path_parts = (uri.path || "") |> String.trim("/") |> String.split("/", trim: true),
         true <- path_parts != [] do
      project_id = List.last(path_parts)
      prefix_parts = Enum.drop(path_parts, -1)
      prefix = if prefix_parts == [], do: "", else: "/" <> Enum.join(prefix_parts, "/")
      port = if uri.port && uri.port not in [80, 443], do: ":#{uri.port}", else: ""

      {:ok,
       %{
         public_key: pub_key,
         project_id: project_id,
         store_url: "#{uri.scheme}://#{uri.host}#{port}#{prefix}/api/#{project_id}/store/",
         envelope_url: "#{uri.scheme}://#{uri.host}#{port}#{prefix}/api/#{project_id}/envelope/"
       }}
    else
      _ -> :error
    end
  end

  def parse_dsn(_), do: :error

  defp resolve_config(opts) do
    dsn = opts[:dsn] || System.get_env("SENTRY_DSN")

    case parse_dsn(dsn) do
      {:ok, parsed} ->
        raw_env =
          opts[:environment] || System.get_env("SENTRY_ENVIRONMENT") || System.get_env("NODE_ENV")

        environment = if is_binary(raw_env) and raw_env != "", do: raw_env

        raw_rate = opts[:traces_sample_rate] || System.get_env("SENTRY_TRACES_SAMPLE_RATE")

        traces_sample_rate =
          cond do
            is_number(raw_rate) and raw_rate >= 0 and raw_rate <= 1 ->
              raw_rate

            is_binary(raw_rate) and raw_rate != "" ->
              case Float.parse(raw_rate) do
                {r, ""} when r >= 0 and r <= 1 -> r
                _ -> nil
              end

            true ->
              nil
          end

        Map.merge(parsed, %{environment: environment, traces_sample_rate: traces_sample_rate})

      :error ->
        nil
    end
  end

  def set_user(opts \\ [], user) do
    ensure_table()
    key = Keyword.get(opts, :instance_key, :default)

    if resolve_config(opts) do
      normalized = normalize_user(user)
      :ets.insert(@state_table, {key, normalized})
    end

    :ok
  end

  defp current_user(opts) do
    ensure_table()
    key = Keyword.get(opts, :instance_key, :default)

    case :ets.lookup(@state_table, key) do
      [{^key, user}] -> user
      _ -> nil
    end
  end

  defp normalize_user(nil), do: nil

  defp normalize_user(u) when is_map(u) do
    %{
      "id" => u[:id] || u["id"],
      "email" => u[:email] || u["email"],
      "username" => u[:username] || u["username"],
      "ip_address" => u[:ipAddress] || u["ipAddress"] || u[:ip_address] || u["ip_address"]
    }
    |> Map.reject(fn {_, v} -> is_nil(v) end)
  end

  def capture_exception(opts \\ [], error, context \\ nil) do
    case resolve_config(opts) do
      nil ->
        nil

      cfg ->
        event_id = :crypto.strong_rand_bytes(16) |> Base.encode16(case: :lower)

        {type_name, msg} =
          cond do
            is_exception(error) -> {inspect(error.__struct__), Exception.message(error)}
            is_binary(error) -> {"Error", error}
            true -> {"Error", inspect(error)}
          end

        event =
          build_event(opts, cfg, event_id, context, "error")
          |> Map.put("exception", %{"values" => [%{"type" => type_name, "value" => msg}]})

        send_event(opts, cfg, event)
        event_id
    end
  end

  def capture_message(opts \\ [], message, context \\ nil) do
    case resolve_config(opts) do
      nil ->
        nil

      cfg ->
        event_id = :crypto.strong_rand_bytes(16) |> Base.encode16(case: :lower)

        event =
          build_event(opts, cfg, event_id, context, "info")
          |> Map.put("message", to_string(message))

        send_event(opts, cfg, event)
        event_id
    end
  end

  def flush(_opts \\ [], _timeout \\ nil), do: true

  defp build_event(opts, cfg, event_id, context, default_level) do
    ctx = context || %{}
    ctx_user = ctx[:user] || ctx["user"]
    user = if ctx_user != nil, do: normalize_user(ctx_user), else: current_user(opts)
    extra = ctx[:extra] || ctx["extra"] || %{}
    req_data = ctx[:request] || ctx["request"]
    extra = if req_data != nil, do: Map.put(extra, "request", req_data), else: extra

    %{
      "event_id" => event_id,
      "timestamp" => System.system_time(:second),
      "platform" => "elixir",
      "level" => ctx[:level] || ctx["level"] || default_level,
      "environment" => cfg.environment,
      "tags" => ctx[:tags] || ctx["tags"],
      "user" => user,
      "extra" => if(is_map(extra) and map_size(extra) > 0, do: extra)
    }
    |> Map.reject(fn {_, v} -> is_nil(v) end)
  end

  defp send_event(opts, cfg, event) do
    auth =
      "Sentry sentry_version=7, sentry_key=#{cfg.public_key}, sentry_client=molecule-elixir/1.0"

    req_opts =
      [
        method: :post,
        url: cfg.store_url,
        headers: [{"x-sentry-auth", auth}, {"content-type", "application/json"}],
        body: Jason.encode!(event),
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 10_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    Req.request(req_opts)
    :ok
  end
end

defmodule Molecule.Esign.HelloSign do
  @moduledoc "HelloSign / Dropbox Sign v3 e-signature provider."
  @behaviour Molecule.Esign
  alias Molecule.EmailsInbound.Helpers, as: InboundHelpers

  @default_base_url "https://api.hellosign.com/v3"

  defp field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  defp field(_, _), do: nil
  defp compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  defp api_key!(opts) do
    key = opts[:api_key] || System.get_env("HELLOSIGN_API_KEY")

    if key in [nil, ""] do
      InboundHelpers.config_not_configured!("HELLOSIGN_API_KEY", "e-signature")
    end

    key
  end

  defp base_url(opts), do: String.trim_trailing(opts[:base_url] || @default_base_url, "/")

  defp sanitize(msg, key, fallback) do
    if is_binary(key) and key != "" and String.contains?(msg, key), do: fallback, else: msg
  end

  defp request(opts, method, path, extra \\ []) do
    key = api_key!(opts)
    auth = "Basic " <> Base.encode64(key <> ":")
    raw_mode = Keyword.get(extra, :raw, false)

    headers =
      [{"authorization", auth}] ++
        Keyword.get(extra, :headers, [])

    req_opts =
      [
        method: method,
        url: base_url(opts) <> path,
        headers: headers,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o -> if raw_mode, do: Keyword.put(o, :decode_body, false), else: o end)
      |> then(fn o ->
        cond do
          Keyword.has_key?(extra, :json) -> Keyword.put(o, :json, extra[:json])
          Keyword.has_key?(extra, :body) -> Keyword.put(o, :body, extra[:body])
          true -> o
        end
      end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 ->
        body

      {:ok, %{status: status, body: body}} ->
        raw_msg =
          (is_map(body) && get_in(body, ["error", "error_msg"])) ||
            "HelloSign API request failed (#{status})"

        raise RuntimeError, sanitize(raw_msg, key, "HelloSign API request failed (#{status})")

      {:error, reason} ->
        raise RuntimeError,
              sanitize(
                "HelloSign request failed: #{inspect(reason)}",
                key,
                "HelloSign request failed"
              )
    end
  end

  defp map_signer_status("signed"), do: "signed"
  defp map_signer_status(s) when s in ["declined", "on_hold"], do: "declined"
  defp map_signer_status("awaiting_signature"), do: "pending"
  defp map_signer_status("expired"), do: "expired"
  defp map_signer_status(_), do: "pending"

  defp map_signature_request(raw) do
    sr = raw["signature_request"] || raw

    signers =
      Enum.map(sr["signatures"] || [], fn s ->
        signed_at =
          if is_integer(s["signed_at"]),
            do: DateTime.from_unix!(s["signed_at"], :second) |> DateTime.to_iso8601()

        compact(%{
          "id" => s["signature_id"],
          "name" => s["signer_name"],
          "email" => s["signer_email_address"],
          "role" => s["signer_role"],
          "status" => map_signer_status(s["status_code"]),
          "signedAt" => signed_at
        })
      end)

    status =
      cond do
        sr["is_declined"] == true -> "declined"
        sr["is_complete"] == true -> "signed"
        sr["has_error"] == true -> "cancelled"
        true -> "awaiting_signatures"
      end

    signed_at =
      if status == "signed" do
        signers
        |> Enum.map(& &1["signedAt"])
        |> Enum.reject(&is_nil/1)
        |> Enum.max(fn -> nil end)
      end

    compact(%{
      "id" => sr["signature_request_id"],
      "title" => sr["title"],
      "status" => status,
      "signers" => signers,
      "signedAt" => signed_at,
      "signingUrl" => sr["signing_url"]
    })
  end

  @impl true
  def create_signature_request(opts \\ [], input) do
    title = field(input, :title)
    message = field(input, :message)
    signers = field(input, :signers) || []
    cc = field(input, :ccEmails) || field(input, :cc)
    doc = field(input, :document)

    res =
      cond do
        is_binary(doc) ->
          boundary = "mol_hs_" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)

          fields =
            [{"title", title}, {"subject", title}] ++
              if(is_binary(message), do: [{"message", message}], else: []) ++
              (signers
               |> Enum.with_index()
               |> Enum.flat_map(fn {s, i} ->
                 [
                   {"signers[#{i}][name]", field(s, :name)},
                   {"signers[#{i}][email_address]", field(s, :email)}
                 ] ++
                   if(field(s, :role), do: [{"signers[#{i}][role]", field(s, :role)}], else: [])
               end)) ++
              ((cc || [])
               |> Enum.with_index()
               |> Enum.map(fn {addr, i} -> {"cc_email_addresses[#{i}]", addr} end))

          parts =
            Enum.map(fields, fn {k, v} ->
              "--#{boundary}\r\nContent-Disposition: form-data; name=\"#{k}\"\r\n\r\n#{v}\r\n"
            end) ++
              [
                "--#{boundary}\r\nContent-Disposition: form-data; name=\"file[0]\"; filename=\"document.pdf\"\r\nContent-Type: application/pdf\r\n\r\n" <>
                  doc <> "\r\n--#{boundary}--\r\n"
              ]

          request(opts, :post, "/signature_request/send",
            headers: [{"content-type", "multipart/form-data; boundary=#{boundary}"}],
            body: IO.iodata_to_binary(parts)
          )

        is_map(doc) and field(doc, :templateId) != nil ->
          prefill = field(doc, :prefill) || %{}

          custom_fields =
            if is_map(prefill) and map_size(prefill) > 0 do
              Enum.map(prefill, fn {k, v} ->
                %{"name" => to_string(k), "value" => to_string(v)}
              end)
            end

          payload =
            compact(%{
              "template_ids" => [field(doc, :templateId)],
              "title" => title,
              "subject" => title,
              "message" => message,
              "signers" =>
                signers
                |> Enum.with_index()
                |> Enum.map(fn {s, idx} ->
                  %{
                    "name" => field(s, :name),
                    "email_address" => field(s, :email),
                    "role" => field(s, :role) || "Signer #{idx + 1}"
                  }
                end),
              "cc_email_addresses" => cc,
              "custom_fields" => custom_fields
            })

          request(opts, :post, "/signature_request/send_with_template", json: payload)

        is_map(doc) and field(doc, :url) != nil ->
          payload =
            compact(%{
              "title" => title,
              "subject" => title,
              "message" => message,
              "file_url" => [field(doc, :url)],
              "signers" =>
                Enum.map(signers, fn s ->
                  compact(%{
                    "name" => field(s, :name),
                    "email_address" => field(s, :email),
                    "role" => field(s, :role)
                  })
                end),
              "cc_email_addresses" => cc
            })

          request(opts, :post, "/signature_request/send", json: payload)

        true ->
          raise ArgumentError, "Unsupported HelloSign document input."
      end

    map_signature_request(res)
  end

  @impl true
  def get_signature_request(opts \\ [], id) do
    res = request(opts, :get, "/signature_request/#{URI.encode_www_form(id)}")
    map_signature_request(res)
  end

  @impl true
  def cancel_signature_request(opts \\ [], id) do
    request(opts, :post, "/signature_request/cancel/#{URI.encode_www_form(id)}")
    :ok
  end

  @impl true
  def get_signed_document(opts \\ [], id) do
    request(opts, :get, "/signature_request/files/#{URI.encode_www_form(id)}?file_type=pdf",
      raw: true
    )
  end

  @impl true
  def process_webhook(opts \\ [], _headers, body) do
    key = api_key!(opts)

    payload =
      cond do
        is_map(body) and is_binary(body["json"]) -> Jason.decode!(body["json"])
        is_map(body) and is_binary(body[:json]) -> Jason.decode!(body[:json])
        is_map(body) -> body
        true -> raise ArgumentError, "HelloSign webhook body is not an object."
      end

    unless is_map(payload) do
      raise ArgumentError, "HelloSign webhook body is not an object."
    end

    ev = payload["event"] || %{}
    ev_time = ev["event_time"]
    ev_type = ev["event_type"]
    ev_hash = ev["event_hash"]

    if ev_time in [nil, ""] or ev_type in [nil, ""] or ev_hash in [nil, ""] do
      raise ArgumentError, "HelloSign webhook missing event_time/event_type/event_hash."
    end

    expected =
      :crypto.mac(:hmac, :sha256, key, "#{ev_time}#{ev_type}") |> Base.encode16(case: :lower)

    unless InboundHelpers.safe_equal?(String.downcase(to_string(ev_hash)), expected) do
      raise RuntimeError, "HelloSign webhook signature verification failed."
    end

    mapped_type =
      case ev_type do
        "signature_request_signed" ->
          "signature_request_signed"

        "signature_request_all_signed" ->
          "signature_request_all_signed"

        "signature_request_declined" ->
          "signature_request_declined"

        t when t in ["signature_request_canceled", "signature_request_cancelled"] ->
          "signature_request_cancelled"

        "signature_request_expired" ->
          "signature_request_expired"

        _ ->
          "unknown"
      end

    sr = payload["signature_request"] || %{}
    sigs = sr["signatures"] || []
    related_id = get_in(ev, ["event_metadata", "related_signature_id"])

    acted = Enum.filter(sigs, &(&1["status_code"] in ["signed", "declined"]))

    signer =
      cond do
        is_binary(related_id) ->
          Enum.find(acted, &(&1["signature_id"] == related_id))

        true ->
          List.first(acted)
      end

    compact(%{
      "type" => mapped_type,
      "signatureRequestId" => sr["signature_request_id"],
      "signerEmail" => if(is_map(signer), do: signer["signer_email_address"]),
      "raw" => payload
    })
  end
end

defmodule Molecule.HTTP.Relay do
  @moduledoc "Egress HTTP relay client forwarding HTTP(S) requests through a Basic-authenticated JSON relay."

  @relay_url_env "MOLECULE_EGRESS_RELAY_URL"
  @relay_cred_env "MOLECULE_EGRESS_CREDENTIAL"
  @default_max_redirects 5
  @redirect_statuses [301, 302, 303, 307, 308]
  @null_body_statuses [101, 204, 205, 304]

  defmodule RelayError do
    defexception [:kind, :message, :status]
  end

  defmodule HttpError do
    defexception [:message, :status, :code, :is_timeout, :is_aborted, :response]
  end

  def relay_url_env, do: @relay_url_env
  def relay_credential_env, do: @relay_cred_env
  def default_max_redirects, do: @default_max_redirects
  def redirect_statuses, do: @redirect_statuses
  def null_body_statuses, do: @null_body_statuses

  def authorization_for(credential) when is_binary(credential) do
    trimmed = credential |> String.trim() |> String.replace(~r/^Basic\s+/i, "")
    encoded = if String.contains?(trimmed, ":"), do: Base.encode64(trimmed), else: trimmed
    "Basic " <> encoded
  end

  def resolve_relay_config(opts \\ []) do
    url_raw = opts[:relay_url] || System.get_env(@relay_url_env)
    cred_raw = opts[:credential] || System.get_env(@relay_cred_env)

    if url_raw in [nil, ""] do
      raise RelayError,
        kind: "config",
        message:
          "No egress relay URL is configured. Set MOLECULE_EGRESS_RELAY_URL or pass relayUrl."
    end

    if cred_raw in [nil, ""] do
      raise RelayError,
        kind: "config",
        message:
          "No egress credential is configured. Set MOLECULE_EGRESS_CREDENTIAL or pass credential."
    end

    uri = URI.parse(url_raw)

    unless uri.scheme in ["http", "https"] and is_binary(uri.host) and uri.host != "" do
      raise RelayError, kind: "config", message: "MOLECULE_EGRESS_RELAY_URL is not a valid URL."
    end

    %{
      relay_url: url_raw,
      relay_uri: uri,
      authorization: authorization_for(cred_raw),
      max_redirects: Keyword.get(opts, :max_redirects, @default_max_redirects),
      bypass: opts[:bypass],
      plug: opts[:plug]
    }
  end

  def is_relay_endpoint?(url, relay_uri) do
    u = if is_binary(url), do: URI.parse(url), else: url

    origin(u) == origin(relay_uri) and
      String.trim_trailing(u.path || "/", "/") == String.trim_trailing(relay_uri.path || "/", "/")
  end

  defp origin(u) do
    port = u.port || if(u.scheme == "https", do: 443, else: 80)
    {String.downcase(u.scheme || ""), String.downcase(u.host || ""), port}
  end

  def drop_body_headers(headers) do
    Enum.reject(headers, fn {k, _} ->
      String.downcase(to_string(k)) in [
        "content-type",
        "content-length",
        "content-encoding",
        "content-language"
      ]
    end)
    |> Map.new()
  end

  def drop_cross_origin_headers(headers) do
    Enum.reject(headers, fn {k, _} ->
      String.downcase(to_string(k)) in ["authorization", "cookie", "proxy-authorization"]
    end)
    |> Map.new()
  end

  def relay_fetch(opts, url, req \\ %{}) do
    cfg = resolve_relay_config(opts)
    uri = URI.parse(url)
    method = String.upcase(to_string(req[:method] || req["method"] || "GET"))
    body = req[:body] || req["body"]
    redirect_mode = to_string(req[:redirect] || req["redirect"] || "follow")
    headers = normalize_headers(req[:headers] || req["headers"] || %{})

    if method in ["GET", "HEAD"] and body != nil do
      raise ArgumentError, "Request with GET/HEAD method cannot have body."
    end

    bypass? =
      uri.scheme not in ["http", "https"] or
        is_relay_endpoint?(uri, cfg.relay_uri) or
        (is_function(cfg.bypass, 1) and cfg.bypass.(url) == true)

    if bypass? do
      direct_fetch(cfg, uri, method, headers, body, req[:timeout])
    else
      do_relay_hops(cfg, uri, method, headers, body, redirect_mode, 0, req[:timeout])
    end
  end

  defp do_relay_hops(cfg, uri, method, headers, body, redirect_mode, hop, timeout) do
    payload =
      %{
        "url" => URI.to_string(uri),
        "method" => method,
        "headers" => headers
      }
      |> then(fn p ->
        if is_binary(body), do: Map.put(p, "bodyBase64", Base.encode64(body)), else: p
      end)

    req_opts =
      [
        method: :post,
        url: cfg.relay_url,
        headers: [
          {"content-type", "application/json"},
          {"authorization", cfg.authorization}
        ],
        body: Jason.encode!(payload),
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: timeout || 15_000
      ]
      |> then(fn o -> if cfg.plug, do: Keyword.put(o, :plug, cfg.plug), else: o end)
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, headers: resp_headers, body: resp_body}} ->
        flat = flatten_headers(resp_headers)

        cond do
          flat["x-relay-error"] == "1" ->
            err_msg =
              case Jason.decode(resp_body) do
                {:ok, %{"error" => msg}} when is_binary(msg) and msg != "" ->
                  msg

                _ ->
                  if(resp_body != "",
                    do: resp_body,
                    else: "Egress relay refused request (#{status})"
                  )
              end

            raise RelayError, kind: "refused", status: status, message: err_msg

          status != 200 ->
            raise RelayError,
              kind: "unavailable",
              status: status,
              message:
                "The egress relay answered HTTP #{status} without a relay error; the relay may be unreachable or misconfigured."

          true ->
            upstream_status =
              case Integer.parse(flat["x-relay-status"] || "") do
                {code, ""} when code in 200..599 ->
                  code

                _ ->
                  raise RelayError,
                    kind: "protocol",
                    status: status,
                    message:
                      "The egress relay answered without a valid X-Relay-Status header; verify the relay endpoint."
              end

            clean_headers =
              Enum.reject(flat, fn {k, _} ->
                k in ["x-relay-status", "x-relay-error"] or
                  String.starts_with?(k, "access-control-")
              end)
              |> Map.new()

            body_out = if upstream_status in @null_body_statuses, do: "", else: resp_body
            location = clean_headers["location"]

            if upstream_status in @redirect_statuses and is_binary(location) and location != "" do
              case redirect_mode do
                "manual" ->
                  %{status: upstream_status, headers: clean_headers, body: body_out}

                "error" ->
                  raise RelayError,
                    kind: "redirect",
                    status: upstream_status,
                    message: "Redirect blocked (redirect: error)."

                _ ->
                  if hop >= cfg.max_redirects do
                    raise RelayError,
                      kind: "redirect",
                      status: upstream_status,
                      message: "Too many redirects (more than #{cfg.max_redirects})."
                  end

                  next_uri = URI.merge(uri, location)

                  unless next_uri.scheme in ["http", "https"] do
                    raise RelayError,
                      kind: "redirect",
                      status: upstream_status,
                      message: "Unsupported redirect protocol: #{next_uri.scheme}"
                  end

                  {next_method, next_body, next_headers} =
                    if upstream_status in [301, 302, 303] and method != "HEAD" do
                      {"GET", nil, drop_body_headers(headers)}
                    else
                      {method, body, headers}
                    end

                  next_headers =
                    if origin(next_uri) != origin(uri),
                      do: drop_cross_origin_headers(next_headers),
                      else: next_headers

                  do_relay_hops(
                    cfg,
                    next_uri,
                    next_method,
                    next_headers,
                    next_body,
                    redirect_mode,
                    hop + 1,
                    timeout
                  )
              end
            else
              %{status: upstream_status, headers: clean_headers, body: body_out}
            end
        end

      {:error, %{reason: :timeout}} ->
        raise HttpError,
          message: "Request timed out after #{timeout || 15_000}ms",
          code: "ETIMEDOUT",
          is_timeout: true,
          is_aborted: true

      {:error, reason} ->
        raise RelayError,
          kind: "unavailable",
          message: "Relay transport failed: #{inspect(reason)}"
    end
  end

  defp direct_fetch(cfg, uri, method, headers, body, timeout) do
    m = method |> String.downcase() |> String.to_existing_atom()

    req_opts =
      [
        method: m,
        url: URI.to_string(uri),
        headers: Map.to_list(headers),
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: timeout || 15_000
      ]
      |> then(fn o -> if body != nil, do: Keyword.put(o, :body, body), else: o end)
      |> then(fn o -> if cfg.plug, do: Keyword.put(o, :plug, cfg.plug), else: o end)
      |> Molecule.Services.connection()

    {:ok, %{status: s, headers: h, body: b}} = Req.request(req_opts)
    %{status: s, headers: flatten_headers(h), body: b}
  end

  def request(opts, config) do
    url = config[:url] || config["url"]
    method = String.upcase(to_string(config[:method] || config["method"] || "GET"))
    params = config[:params] || config["params"]
    data = config[:data] || config["data"]
    resp_type = to_string(config[:responseType] || config["responseType"] || "json")
    headers = normalize_headers(config[:headers] || config["headers"] || %{})

    full_url =
      if is_map(params) and map_size(params) > 0 do
        uri = URI.parse(url)
        existing = URI.query_decoder(uri.query || "") |> Enum.to_list()
        extra = Enum.map(params, fn {k, v} -> {to_string(k), to_string(v)} end)
        URI.to_string(%{uri | query: URI.encode_query(existing ++ extra)})
      else
        url
      end

    {headers, body} =
      cond do
        is_nil(data) -> {headers, nil}
        is_binary(data) -> {headers, data}
        true -> {Map.put_new(headers, "content-type", "application/json"), Jason.encode!(data)}
      end

    res =
      relay_fetch(opts, full_url, %{
        method: method,
        headers: headers,
        body: body,
        timeout: config[:timeout]
      })

    if res.status < 200 or res.status >= 300 do
      reason = Plug.Conn.Status.reason_phrase(res.status)
      raise HttpError, message: "HTTP #{res.status}: #{reason}", status: res.status, response: res
    end

    parsed =
      case resp_type do
        "text" ->
          res.body

        "arraybuffer" ->
          res.body

        "blob" ->
          res.body

        _ ->
          if res.body == "" do
            nil
          else
            case Jason.decode(res.body) do
              {:ok, val} -> val
              {:error, _} -> nil
            end
          end
      end

    %{data: parsed, status: res.status, headers: res.headers}
  end

  def get(opts, url, cfg \\ %{}), do: request(opts, Map.merge(cfg, %{method: "GET", url: url}))

  def post(opts, url, data \\ nil, cfg \\ %{}),
    do: request(opts, Map.merge(cfg, %{method: "POST", url: url, data: data}))

  def put(opts, url, data \\ nil, cfg \\ %{}),
    do: request(opts, Map.merge(cfg, %{method: "PUT", url: url, data: data}))

  def patch(opts, url, data \\ nil, cfg \\ %{}),
    do: request(opts, Map.merge(cfg, %{method: "PATCH", url: url, data: data}))

  def delete(opts, url, cfg \\ %{}),
    do: request(opts, Map.merge(cfg, %{method: "DELETE", url: url}))

  defp normalize_headers(h) when is_map(h) do
    Map.new(h, fn {k, v} -> {String.downcase(to_string(k)), to_string(v)} end)
  end

  defp flatten_headers(h) when is_map(h) do
    Map.new(h, fn {k, v} ->
      val =
        case v do
          [first | _] -> to_string(first)
          other -> to_string(other)
        end

      {String.downcase(to_string(k)), val}
    end)
  end
end

defmodule Molecule.Kyc.StripeIdentity do
  @moduledoc "Stripe Identity KYC verification session and webhook provider."
  @behaviour Molecule.Kyc
  alias Molecule.EmailsInbound.Helpers, as: InboundHelpers

  @default_api_base "https://api.stripe.com"
  @default_api_version "2024-06-20"
  @default_tolerance 300

  defp field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  defp field(_, _), do: nil
  defp compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  defp secret_key!(opts) do
    key = opts[:secret_key] || System.get_env("STRIPE_SECRET_KEY")

    if key in [nil, ""] do
      InboundHelpers.config_not_configured!("STRIPE_SECRET_KEY", "identity verification")
    end

    key
  end

  defp webhook_secret!(opts) do
    key = opts[:webhook_secret] || System.get_env("STRIPE_IDENTITY_WEBHOOK_SECRET")

    if key in [nil, ""] do
      InboundHelpers.config_not_configured!(
        "STRIPE_IDENTITY_WEBHOOK_SECRET",
        "identity verification webhooks"
      )
    end

    key
  end

  defp request(opts, scope, method, path, form \\ nil) do
    key = secret_key!(opts)
    base = String.trim_trailing(opts[:api_base_url] || @default_api_base, "/")
    api_version = opts[:api_version] || @default_api_version

    headers = [
      {"authorization", "Bearer " <> key},
      {"accept", "application/json"},
      {"stripe-version", api_version}
    ]

    req_opts =
      [
        method: method,
        url: base <> path,
        headers: headers,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o -> if form != nil, do: Keyword.put(o, :form, form), else: o end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        body

      {:ok, %{status: status, body: body}} ->
        code = is_map(body) && get_in(body, ["error", "code"])
        code_part = if code, do: " code=#{code}", else: ""
        raise RuntimeError, "Stripe Identity #{scope} failed status=#{status}#{code_part}"

      {:error, %{reason: :timeout}} ->
        raise RuntimeError, "Stripe Identity #{scope} failed code=timeout"

      {:error, _} ->
        raise RuntimeError, "Stripe Identity #{scope} failed"
    end
  end

  defp map_status("verified"), do: "verified"
  defp map_status("canceled"), do: "canceled"
  defp map_status("processing"), do: "processing"
  defp map_status(s) when s in ["requires_input", "requires_action"], do: "requires_input"
  defp map_status(_), do: "pending"

  defp map_type(t) when t in ["document", "id_number", "address"], do: t
  defp map_type(_), do: nil

  defp map_session_status(raw) do
    last_err = raw["last_error"] || %{}

    compact(%{
      "sessionId" => raw["id"],
      "status" => map_status(raw["status"]),
      "type" => map_type(raw["type"]),
      "lastErrorCode" => last_err["code"],
      "lastErrorReason" => last_err["reason"]
    })
  end

  @impl true
  def create_verification_session(opts \\ [], options) do
    type = field(options, :type)
    user_id = field(options, :userId)
    return_url = field(options, :returnUrl)
    extra_meta = field(options, :metadata) || %{}

    form =
      [
        {"type", type},
        {"metadata[molecule_user_id]", user_id},
        {"metadata[molecule_verification_type]", type}
      ] ++
        if(is_binary(return_url) and return_url != "", do: [{"return_url", return_url}], else: []) ++
        Enum.map(extra_meta, fn {k, v} -> {"metadata[#{k}]", to_string(v)} end)

    raw = request(opts, "createSession", :post, "/v1/identity/verification_sessions", form)

    if raw["id"] in [nil, ""] do
      raise RuntimeError, "Stripe Identity createSession failed: missing id in response"
    end

    compact(%{
      "sessionId" => raw["id"],
      "url" => raw["url"],
      "expiresAt" => if(is_integer(raw["expires_at"]), do: raw["expires_at"] * 1000)
    })
    |> Map.put_new("url", nil)
  end

  @impl true
  def get_verification_status(opts \\ [], session_id) do
    raw =
      request(
        opts,
        "getStatus",
        :get,
        "/v1/identity/verification_sessions/#{URI.encode_www_form(session_id)}"
      )

    if raw["id"] in [nil, ""] do
      raise RuntimeError, "Stripe Identity getStatus failed: missing id in response"
    end

    map_session_status(raw)
  end

  @impl true
  def cancel_verification_session(opts \\ [], session_id) do
    raw =
      request(
        opts,
        "cancelSession",
        :post,
        "/v1/identity/verification_sessions/#{URI.encode_www_form(session_id)}/cancel"
      )

    if raw["id"] in [nil, ""] do
      raise RuntimeError, "Stripe Identity cancelSession failed: missing id in response"
    end

    map_session_status(raw)
  end

  def verify_stripe_signature(opts \\ [], header_val, raw_body, secret) do
    if header_val in [nil, ""] do
      raise RuntimeError, "Stripe Identity webhook signature missing"
    end

    parts =
      header_val
      |> String.split(",")
      |> Enum.map(&String.trim/1)
      |> Enum.reduce(%{t: nil, v1: []}, fn part, acc ->
        case String.split(part, "=", parts: 2) do
          ["t", v] -> %{acc | t: v}
          ["v1", v] when v != "" -> %{acc | v1: [v | acc.v1]}
          _ -> acc
        end
      end)

    t_int =
      case parts.t && Integer.parse(parts.t) do
        {n, ""} -> n
        _ -> nil
      end

    if is_nil(t_int) or parts.v1 == [] do
      raise RuntimeError, "Stripe Identity webhook signature malformed"
    end

    tolerance = Keyword.get(opts, :webhook_tolerance_seconds, @default_tolerance)
    now_sec = opts[:now_seconds] || System.system_time(:second)

    if abs(now_sec - t_int) > tolerance do
      raise RuntimeError, "Stripe Identity webhook signature expired"
    end

    expected =
      :crypto.mac(:hmac, :sha256, secret, "#{t_int}.#{raw_body}") |> Base.encode16(case: :lower)

    unless Enum.any?(parts.v1, &InboundHelpers.safe_equal?(String.downcase(&1), expected)) do
      raise RuntimeError, "Stripe Identity webhook signature mismatch"
    end

    :ok
  end

  @impl true
  def process_webhook(opts \\ [], headers, raw_body) do
    secret = webhook_secret!(opts)
    sig_header = InboundHelpers.header(headers, "stripe-signature")
    raw_str = if is_binary(raw_body), do: raw_body, else: IO.iodata_to_binary(raw_body)
    verify_stripe_signature(opts, sig_header, raw_str, secret)

    event =
      case Jason.decode(raw_str) do
        {:ok, m} when is_map(m) -> m
        _ -> raise RuntimeError, "Stripe Identity webhook payload is not valid JSON"
      end

    mapped_type =
      case event["type"] do
        "identity.verification_session.verified" ->
          "verification.verified"

        "identity.verification_session.requires_input" ->
          "verification.requires_input"

        "identity.verification_session.canceled" ->
          "verification.canceled"

        other ->
          raise RuntimeError, "Stripe Identity webhook event type not supported: #{other || ""}"
      end

    obj = get_in(event, ["data", "object"]) || %{}

    if obj["id"] in [nil, ""] do
      raise RuntimeError, "Stripe Identity webhook payload missing session id"
    end

    meta = obj["metadata"] || %{}
    last_err = obj["last_error"] || %{}

    compact(%{
      "type" => mapped_type,
      "sessionId" => obj["id"],
      "userId" => meta["molecule_user_id"],
      "verificationType" => map_type(obj["type"] || meta["molecule_verification_type"]),
      "metadata" => if(map_size(meta) > 0, do: meta),
      "lastErrorCode" => last_err["code"],
      "lastErrorReason" => last_err["reason"],
      "raw" => event
    })
  end
end
