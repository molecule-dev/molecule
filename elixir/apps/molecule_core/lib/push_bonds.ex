defmodule Molecule.Push.FCM do
  @moduledoc "Firebase Cloud Messaging (HTTP v1) native push provider using RS256 service-account JWTs."
  alias Molecule.OAuth.Crypto
  alias Molecule.Push

  @default_token_uri "https://oauth2.googleapis.com/token"
  @default_endpoint_base "https://fcm.googleapis.com"
  @fcm_scope "https://www.googleapis.com/auth/firebase.messaging"
  @token_skew_ms 60_000
  @token_cache_table :molecule_fcm_token_cache

  defmodule FcmPushError do
    defexception [:message, :status_code, :body]
  end

  def platform, do: "fcm"

  def clear_token_cache do
    if :ets.whereis(@token_cache_table) != :undefined,
      do: :ets.delete_all_objects(@token_cache_table)

    :ok
  end

  defp ensure_cache do
    if :ets.whereis(@token_cache_table) == :undefined do
      try do
        :ets.new(@token_cache_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  def resolve_credentials(opts \\ []) do
    json_str = opts[:service_account_json] || System.get_env("FCM_SERVICE_ACCOUNT_JSON")

    creds =
      if is_binary(json_str) and json_str != "" do
        case Jason.decode(json_str) do
          {:ok, map} when is_map(map) ->
            %{
              project_id: map["project_id"],
              client_email: map["client_email"],
              private_key: map["private_key"],
              token_uri: map["token_uri"] || opts[:token_uri] || @default_token_uri
            }

          {:error, err} ->
            raise ArgumentError, "Invalid FCM_SERVICE_ACCOUNT_JSON: #{Exception.message(err)}"
        end
      else
        raw_key = opts[:private_key] || System.get_env("FCM_PRIVATE_KEY")

        %{
          project_id: opts[:project_id] || System.get_env("FCM_PROJECT_ID"),
          client_email: opts[:client_email] || System.get_env("FCM_CLIENT_EMAIL"),
          private_key: if(is_binary(raw_key), do: String.replace(raw_key, "\\n", "\n")),
          token_uri: opts[:token_uri] || @default_token_uri
        }
      end

    if creds.project_id in [nil, ""] or creds.client_email in [nil, ""] or
         creds.private_key in [nil, ""] do
      raise RuntimeError,
            "FCM push notifications not configured. Set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY."
    end

    creds
  end

  def build_service_account_jwt(creds, now_sec \\ System.system_time(:second)) do
    header = %{"alg" => "RS256", "typ" => "JWT"}

    claims = %{
      "iss" => creds.client_email,
      "sub" => creds.client_email,
      "scope" => @fcm_scope,
      "aud" => creds.token_uri || @default_token_uri,
      "iat" => now_sec,
      "exp" => now_sec + 3600
    }

    h = Crypto.base64url_encode(Jason.encode!(header))
    p = Crypto.base64url_encode(Jason.encode!(claims))
    signing_input = h <> "." <> p
    [entry | _] = :public_key.pem_decode(String.replace(creds.private_key, "\\n", "\n"))
    priv_key = :public_key.pem_entry_decode(entry)
    sig = :public_key.sign(signing_input, :sha256, priv_key)
    signing_input <> "." <> Crypto.base64url_encode(sig)
  end

  defp get_access_token(opts, creds) do
    ensure_cache()
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    cache_key = {creds.project_id, creds.client_email, creds.token_uri}

    case :ets.lookup(@token_cache_table, cache_key) do
      [{^cache_key, token, expires_at}] when expires_at - @token_skew_ms > now_ms ->
        token

      _ ->
        jwt = build_service_account_jwt(creds, div(now_ms, 1000))

        req_opts =
          [
            method: :post,
            url: creds.token_uri,
            headers: [{"content-type", "application/x-www-form-urlencoded"}],
            body:
              URI.encode_query(%{
                "grant_type" => "urn:ietf:params:oauth:grant-type:jwt-bearer",
                "assertion" => jwt
              }),
            retry: false,
            redirect: false,
            receive_timeout: opts[:timeout_ms] || 15_000
          ]
          |> Keyword.merge(Keyword.take(opts, [:plug]))
          |> Molecule.Services.connection()

        case Req.request(req_opts) do
          {:ok, %{status: status, body: body}} when status in 200..299 ->
            parsed = if is_binary(body), do: Jason.decode!(body), else: body
            token = is_map(parsed) && parsed["access_token"]

            if token in [nil, ""] do
              raise FcmPushError,
                message: "FCM OAuth2 token response missing access_token.",
                status_code: status,
                body: body
            end

            expires_in = (is_map(parsed) && parsed["expires_in"]) || 3600
            :ets.insert(@token_cache_table, {cache_key, token, now_ms + trunc(expires_in * 1000)})
            token

          {:ok, %{status: status, body: body}} ->
            body_str = if is_binary(body), do: body, else: Jason.encode!(body)

            raise FcmPushError,
              message: "FCM OAuth2 token exchange failed (#{status}): #{body_str}",
              status_code: status,
              body: body_str

          {:error, reason} ->
            raise FcmPushError, message: "FCM OAuth2 token exchange failed: #{inspect(reason)}"
        end
    end
  end

  def build_fcm_message(token, payload, options \\ %{}, now_sec \\ System.system_time(:second)) do
    options = options || %{}
    p_opts = Push.field(payload, :options) || %{}
    silent = Push.field(p_opts, :silent) == true
    title = Push.field(payload, :title)
    body = Push.field(p_opts, :body)
    image = Push.field(p_opts, :image)
    tag = Push.field(p_opts, :tag)
    icon = Push.field(p_opts, :icon)
    badge = Push.field(p_opts, :badge)
    raw_data = Push.field(p_opts, :data)

    ttl = Push.field(options, :ttl)
    urgency = Push.field(options, :urgency)
    topic = Push.field(options, :topic)

    msg = %{"token" => token}

    msg =
      if silent do
        msg
      else
        notif =
          %{"title" => title, "body" => body, "image" => image}
          |> Map.reject(fn {_, v} -> is_nil(v) end)

        if map_size(notif) > 0, do: Map.put(msg, "notification", notif), else: msg
      end

    msg =
      if is_map(raw_data) do
        stringified =
          raw_data
          |> Enum.reject(fn {_, v} -> is_nil(v) end)
          |> Map.new(fn {k, v} ->
            {to_string(k), if(is_binary(v), do: v, else: Jason.encode!(v))}
          end)

        if map_size(stringified) > 0, do: Map.put(msg, "data", stringified), else: msg
      else
        msg
      end

    android_notif =
      %{"tag" => tag, "icon" => icon}
      |> Map.reject(fn {_, v} -> is_nil(v) end)

    android =
      %{
        "priority" => if(urgency != nil, do: if(urgency == "high", do: "high", else: "normal")),
        "ttl" => if(is_number(ttl), do: "#{max(0, floor(ttl))}s"),
        "collapse_key" => topic,
        "notification" => if(map_size(android_notif) > 0, do: android_notif)
      }
      |> Map.reject(fn {_, v} -> is_nil(v) end)

    msg = if map_size(android) > 0, do: Map.put(msg, "android", android), else: msg

    apns_headers =
      %{}
      |> then(fn h ->
        cond do
          silent ->
            Map.merge(h, %{"apns-push-type" => "background", "apns-priority" => "5"})

          urgency != nil ->
            Map.put(h, "apns-priority", if(urgency == "high", do: "10", else: "5"))

          true ->
            h
        end
      end)
      |> then(fn h ->
        if is_number(ttl),
          do: Map.put(h, "apns-expiration", Integer.to_string(now_sec + max(0, floor(ttl)))),
          else: h
      end)
      |> then(fn h -> if topic != nil, do: Map.put(h, "apns-collapse-id", topic), else: h end)

    badge_num =
      cond do
        is_integer(badge) -> badge
        is_binary(badge) and Regex.match?(~r/^\d+$/, badge) -> String.to_integer(badge)
        true -> nil
      end

    aps =
      %{
        "content-available" => if(silent, do: 1),
        "badge" => badge_num
      }
      |> Map.reject(fn {_, v} -> is_nil(v) end)

    apns =
      %{
        "headers" => if(map_size(apns_headers) > 0, do: apns_headers),
        "payload" => if(map_size(aps) > 0, do: %{"aps" => aps})
      }
      |> Map.reject(fn {_, v} -> is_nil(v) end)

    msg = if map_size(apns) > 0, do: Map.put(msg, "apns", apns), else: msg
    %{"message" => msg}
  end

  def send(opts \\ [], token, payload, options \\ %{}) do
    creds = resolve_credentials(opts)
    access_token = get_access_token(opts, creds)
    base_url = String.trim_trailing(opts[:endpoint_base_url] || @default_endpoint_base, "/")
    url = "#{base_url}/v1/projects/#{URI.encode_www_form(creds.project_id)}/messages:send"
    now_sec = div(opts[:now_ms] || System.system_time(:millisecond), 1000)
    fcm_body = build_fcm_message(token, payload, options, now_sec)

    req_opts =
      [
        method: :post,
        url: url,
        headers: [{"authorization", "Bearer " <> access_token}],
        json: fcm_body,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, headers: resp_headers, body: resp_body}} when status in 200..299 ->
        body_str = if is_binary(resp_body), do: resp_body, else: Jason.encode!(resp_body)

        hdrs =
          Map.new(resp_headers, fn {k, v} ->
            {String.downcase(k), if(is_list(v), do: List.first(v), else: to_string(v))}
          end)

        %{"statusCode" => status, "headers" => hdrs, "body" => body_str}

      {:ok, %{status: status, body: resp_body}} ->
        if status == 401, do: clear_token_cache()

        err_obj = is_map(resp_body) && resp_body["error"]

        err_code =
          if is_map(err_obj) do
            details = err_obj["details"] || []
            Enum.find_value(details, fn d -> is_map(d) && d["errorCode"] end)
          end

        err_status = is_map(err_obj) && err_obj["status"]
        err_msg = is_map(err_obj) && err_obj["message"]

        norm_status =
          if err_code == "UNREGISTERED" or err_status == "NOT_FOUND" or status in [404, 410],
            do: 410,
            else: status

        msg =
          if is_binary(err_msg) and err_msg != "",
            do: "FCM send failed (#{err_code || err_status}): #{err_msg}",
            else: "FCM send failed with status #{status}"

        err = %FcmPushError{
          message: msg,
          status_code: norm_status,
          body: if(is_binary(resp_body), do: resp_body, else: Jason.encode!(resp_body))
        }

        Molecule.Analytics.track_bond_failure(%{
          bond: "push-notifications-fcm",
          operation: "send",
          error: %{name: "FcmPushError"}
        })

        raise err

      {:error, reason} ->
        err = %FcmPushError{message: "FCM send failed: #{inspect(reason)}"}

        Molecule.Analytics.track_bond_failure(%{
          bond: "push-notifications-fcm",
          operation: "send",
          error: %{name: "FcmPushError"}
        })

        raise err
    end
  end

  def send_many(opts \\ [], tokens, payload, options \\ %{}) do
    tokens
    |> Task.async_stream(
      fn tok ->
        try do
          %{"token" => tok, "result" => send(opts, tok, payload, options)}
        rescue
          e -> %{"token" => tok, "error" => e}
        end
      end,
      ordered: true,
      timeout: :infinity
    )
    |> Enum.map(fn {:ok, res} -> res end)
  end
end

defmodule Molecule.Push.WebPush do
  @moduledoc "RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push provider."
  @behaviour Molecule.Push
  alias Molecule.OAuth.Crypto
  alias Molecule.Push

  @state_table :molecule_web_push_config

  defp ensure_table do
    if :ets.whereis(@state_table) == :undefined do
      try do
        :ets.new(@state_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  def reset_config(key \\ :default) do
    if :ets.whereis(@state_table) != :undefined, do: :ets.delete(@state_table, key)
    :ok
  end

  @impl true
  def generate_vapid_keys(_opts \\ []) do
    {pub, priv} = :crypto.generate_key(:ecdh, :prime256v1)
    %{"publicKey" => Crypto.base64url_encode(pub), "privateKey" => Crypto.base64url_encode(priv)}
  end

  @impl true
  def configure(opts \\ [], config \\ nil) do
    ensure_table()
    cfg = config || %{}
    key = Keyword.get(opts, :instance_key, :default)
    email = Push.field(cfg, :email) || opts[:email] || System.get_env("VAPID_EMAIL")
    pub = Push.field(cfg, :publicKey) || opts[:public_key] || System.get_env("VAPID_PUBLIC_KEY")

    priv =
      Push.field(cfg, :privateKey) || opts[:private_key] || System.get_env("VAPID_PRIVATE_KEY")

    if email not in [nil, ""] and pub not in [nil, ""] and priv not in [nil, ""] do
      subject =
        if String.starts_with?(email, "mailto:") or String.starts_with?(email, "https:"),
          do: email,
          else: "mailto:" <> email

      :ets.insert(@state_table, {key, %{subject: subject, public_key: pub, private_key: priv}})
      :ok
    else
      :unconfigured
    end
  end

  @impl true
  def get_public_key(opts \\ []) do
    ensure_table()
    key = Keyword.get(opts, :instance_key, :default)

    case :ets.lookup(@state_table, key) do
      [{^key, %{public_key: pub}}] -> pub
      _ -> opts[:public_key] || System.get_env("VAPID_PUBLIC_KEY")
    end
  end

  defp resolve_vapid!(opts) do
    ensure_table()
    key = Keyword.get(opts, :instance_key, :default)

    case :ets.lookup(@state_table, key) do
      [{^key, cfg}] ->
        cfg

      _ ->
        configure(opts, nil)

        case :ets.lookup(@state_table, key) do
          [{^key, cfg}] ->
            cfg

          _ ->
            raise RuntimeError,
                  "Push notifications not configured. Set VAPID_EMAIL, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY."
        end
    end
  end

  @doc "Encrypts plaintext with RFC 8291 aes128gcm content encoding."
  def encrypt_aes128gcm(plaintext, ua_pub_b64, auth_secret_b64) do
    {:ok, ua_pub} = Crypto.base64url_decode(ua_pub_b64)
    {:ok, auth_secret} = Crypto.base64url_decode(auth_secret_b64)
    {as_pub, as_priv} = :crypto.generate_key(:ecdh, :prime256v1)
    salt = :crypto.strong_rand_bytes(16)
    shared = :crypto.compute_key(:ecdh, ua_pub, as_priv, :prime256v1)

    prk_key = :crypto.mac(:hmac, :sha256, auth_secret, shared)
    key_info = "WebPush: info" <> <<0>> <> ua_pub <> as_pub
    ikm = hkdf_expand(prk_key, key_info, 32)

    prk = :crypto.mac(:hmac, :sha256, salt, ikm)
    cek = hkdf_expand(prk, "Content-Encoding: aes128gcm" <> <<0>>, 16)
    nonce = hkdf_expand(prk, "Content-Encoding: nonce" <> <<0>>, 12)

    {ciphertext, tag} =
      :crypto.crypto_one_time_aead(:aes_128_gcm, cek, nonce, plaintext <> <<2>>, "", true)

    # RFC 8188 header: salt(16) || rs(4) || idlen(1) || keyid(65)
    salt <>
      <<4096::unsigned-big-integer-size(32), byte_size(as_pub)::8>> <> as_pub <> ciphertext <> tag
  end

  defp hkdf_expand(prk, info, length) do
    :crypto.mac(:hmac, :sha256, prk, info <> <<1>>) |> binary_part(0, length)
  end

  def build_vapid_authorization(endpoint, vapid, now_sec \\ System.system_time(:second)) do
    uri = URI.parse(endpoint)
    port_part = if uri.port && uri.port not in [80, 443], do: ":#{uri.port}", else: ""
    aud = "#{uri.scheme}://#{uri.host}#{port_part}"

    header = %{"typ" => "JWT", "alg" => "ES256"}
    claims = %{"aud" => aud, "exp" => now_sec + 43_200, "sub" => vapid.subject}
    h = Crypto.base64url_encode(Jason.encode!(header))
    p = Crypto.base64url_encode(Jason.encode!(claims))
    signing_input = h <> "." <> p

    {:ok, priv_raw} = Crypto.base64url_decode(vapid.private_key)
    der_sig = :crypto.sign(:ecdsa, :sha256, signing_input, [priv_raw, :prime256v1])
    raw_sig = Crypto.der_to_p1363_p256(der_sig)
    jwt = signing_input <> "." <> Crypto.base64url_encode(raw_sig)
    "vapid t=#{jwt}, k=#{vapid.public_key}"
  end

  @impl true
  def send(opts \\ [], subscription, payload, options \\ nil) do
    vapid = resolve_vapid!(opts)
    options = options || %{}
    endpoint = Push.field(subscription, :endpoint)
    keys = Push.field(subscription, :keys) || %{}
    p256dh = Push.field(keys, :p256dh)
    auth = Push.field(keys, :auth)

    plaintext = if is_binary(payload), do: payload, else: Jason.encode!(payload)
    encrypted = encrypt_aes128gcm(plaintext, p256dh, auth)
    now_sec = div(opts[:now_ms] || System.system_time(:millisecond), 1000)
    auth_header = build_vapid_authorization(endpoint, vapid, now_sec)

    ttl = Push.field(options, :ttl) || 2_419_200
    urgency = Push.field(options, :urgency)
    topic = Push.field(options, :topic)

    headers =
      [
        {"authorization", auth_header},
        {"content-encoding", "aes128gcm"},
        {"content-type", "application/octet-stream"},
        {"ttl", to_string(ttl)}
      ]
      |> then(fn h -> if urgency != nil, do: h ++ [{"urgency", to_string(urgency)}], else: h end)
      |> then(fn h -> if topic != nil, do: h ++ [{"topic", to_string(topic)}], else: h end)

    req_opts =
      [
        method: :post,
        url: endpoint,
        headers: headers,
        body: encrypted,
        decode_body: false,
        compressed: false,
        raw: true,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, headers: resp_headers, body: resp_body}} when status in 200..299 ->
        hdrs =
          Map.new(resp_headers, fn {k, v} ->
            {String.downcase(k), if(is_list(v), do: List.first(v), else: to_string(v))}
          end)

        %{"statusCode" => status, "headers" => hdrs, "body" => to_string(resp_body)}

      {:ok, %{status: status, body: resp_body}} ->
        raise RuntimeError, "Received unexpected response code (#{status}): #{resp_body}"

      {:error, reason} ->
        raise RuntimeError, "Web Push request failed: #{inspect(reason)}"
    end
  end

  @impl true
  def send_many(opts \\ [], subscriptions, payload, options \\ nil) do
    subscriptions
    |> Task.async_stream(
      fn sub ->
        try do
          %{"subscription" => sub, "result" => send(opts, sub, payload, options)}
        rescue
          e -> %{"subscription" => sub, "error" => e}
        end
      end,
      ordered: true,
      timeout: :infinity
    )
    |> Enum.map(fn {:ok, res} -> res end)
  end
end
