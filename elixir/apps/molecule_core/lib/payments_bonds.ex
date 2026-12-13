defmodule Molecule.Payments.Helpers do
  @moduledoc false
  alias Molecule.EmailsInbound.Helpers, as: InboundHelpers

  defdelegate config_not_configured!(key, category, custom \\ nil), to: InboundHelpers
  defdelegate safe_equal?(a, b), to: InboundHelpers
  defdelegate header(headers, name), to: InboundHelpers

  def field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  def field(_, _), do: nil
  def compact(map) when is_map(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  def sha256_hex(bin), do: :crypto.hash(:sha256, bin) |> Base.encode16(case: :lower)

  def encode_stripe_form(params, prefix \\ nil)

  def encode_stripe_form(map, prefix) when is_map(map) do
    map
    |> Enum.reject(fn {_, v} -> is_nil(v) end)
    |> Enum.sort_by(fn {k, _} -> to_string(k) end)
    |> Enum.flat_map(fn {k, v} ->
      key = if prefix, do: "#{prefix}[#{k}]", else: to_string(k)
      encode_stripe_form(v, key)
    end)
  end

  def encode_stripe_form(list, prefix) when is_list(list) do
    list
    |> Enum.with_index()
    |> Enum.flat_map(fn {v, idx} -> encode_stripe_form(v, "#{prefix}[#{idx}]") end)
  end

  def encode_stripe_form(true, prefix), do: [{prefix, "true"}]
  def encode_stripe_form(false, prefix), do: [{prefix, "false"}]
  def encode_stripe_form(val, prefix), do: [{prefix, to_string(val)}]

  def sign_stripe_webhook(raw_body, secret, timestamp \\ System.system_time(:second)) do
    sig =
      :crypto.mac(:hmac, :sha256, secret, "#{timestamp}.#{raw_body}")
      |> Base.encode16(case: :lower)

    "t=#{timestamp},v1=#{sig}"
  end

  def verify_stripe_webhook(
        header_val,
        raw_body,
        secret,
        tolerance \\ 300,
        now_sec \\ System.system_time(:second)
      ) do
    with true <- is_binary(header_val) and header_val != "",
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
           end),
         true <- is_binary(parts.t) and parts.v1 != [],
         {t_int, ""} <- Integer.parse(parts.t),
         true <- abs(now_sec - t_int) <= tolerance do
      expected =
        :crypto.mac(:hmac, :sha256, secret, "#{t_int}.#{raw_body}") |> Base.encode16(case: :lower)

      Enum.any?(parts.v1, &safe_equal?(String.downcase(&1), expected))
    else
      _ -> false
    end
  end
end

defmodule Molecule.Payments.Apple do
  @moduledoc "Apple App Store IAP receipt verification (V1) and App Store Server Notifications V1/V2 (ES256 x5c JWS)."
  alias Molecule.OAuth.Crypto
  alias Molecule.Payments.Helpers

  @prod_url "https://buy.itunes.apple.com/verifyReceipt"
  @sandbox_url "https://sandbox.itunes.apple.com/verifyReceipt"
  @apple_leaf_oid {1, 2, 840, 113_635, 100, 6, 11, 1}
  @apple_inter_oid {1, 2, 840, 113_635, 100, 6, 2, 1}
  @p256_curve_oid {1, 2, 840, 10_045, 3, 1, 7}
  @basic_constraints_oid {2, 5, 29, 19}
  @key_usage_oid {2, 5, 29, 15}

  def provider_name, do: "apple"
  def verify_flow, do: "receipt"
  def notification_flow, do: "server-notification"

  def describe_apple_status(21_000),
    do: "The request to Apple was not a valid JSON POST (malformed request)."

  def describe_apple_status(21_002), do: "The receipt data was malformed or missing."

  def describe_apple_status(21_003),
    do: "The receipt could not be authenticated — not a genuine App Store receipt."

  def describe_apple_status(21_004),
    do:
      "The shared secret does not match Apple’s records — APPLE_SHARED_SECRET is missing or wrong (App Store Connect → App Information → App-Specific Shared Secret)."

  def describe_apple_status(21_005),
    do: "Apple’s receipt server is temporarily unavailable — retry later."

  def describe_apple_status(21_006),
    do: "The receipt is valid but the subscription has expired."

  def describe_apple_status(21_007),
    do:
      "This is a SANDBOX receipt sent to the production endpoint (rejected unless APPLE_ALLOW_SANDBOX_RECEIPTS=true, for local/CI testing only)."

  def describe_apple_status(21_008),
    do: "This is a PRODUCTION receipt sent to the sandbox endpoint."

  def describe_apple_status(21_009),
    do: "Internal Apple data access error — retry later."

  def describe_apple_status(21_010),
    do: "The user account cannot be found or has been deleted."

  def describe_apple_status(_), do: "Unrecognized Apple verifyReceipt status."

  defp allow_sandbox?(opts) do
    case Keyword.fetch(opts, :allow_sandbox) do
      {:ok, val} -> val == true or val == "true"
      :error -> System.get_env("APPLE_ALLOW_SANDBOX_RECEIPTS") == "true"
    end
  end

  defp bundle_id(opts) do
    opts[:bundle_id] || System.get_env("APPLE_IAP_BUNDLE_ID")
  end

  def verify_receipt_raw(opts \\ [], receipt_data, use_sandbox \\ false) do
    secret = opts[:shared_secret] || System.get_env("APPLE_SHARED_SECRET")

    if secret in [nil, ""] do
      Helpers.config_not_configured!("APPLE_SHARED_SECRET", "payments")
    end

    if use_sandbox and not allow_sandbox?(opts) do
      raise RuntimeError, "Sandbox receipts are not accepted."
    end

    url =
      if use_sandbox,
        do: opts[:sandbox_url] || @sandbox_url,
        else: opts[:prod_url] || @prod_url

    req_opts =
      [
        method: :post,
        url: url,
        json: %{
          "receipt-data" => receipt_data,
          "password" => secret,
          "exclude-old-transactions" => true
        },
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: data}} when status in 200..299 and is_map(data) ->
        cond do
          data["status"] == 21_007 and not use_sandbox ->
            if not allow_sandbox?(opts) do
              raise RuntimeError, "Sandbox receipts are not accepted."
            end

            verify_receipt_raw(opts, receipt_data, true)

          data["environment"] == "Sandbox" and not allow_sandbox?(opts) ->
            raise RuntimeError, "Sandbox receipts are not accepted."

          data["status"] == 0 and is_binary(bundle_id(opts)) and bundle_id(opts) != "" and
              get_in(data, ["receipt", "bundle_id"]) != bundle_id(opts) ->
            raise RuntimeError, "Receipt belongs to another App Store bundle."

          true ->
            data
        end

      {:ok, %{status: status}} ->
        raise RuntimeError, "Apple verifyReceipt failed with HTTP #{status}"

      {:error, reason} ->
        raise RuntimeError, "Apple verifyReceipt failed: #{inspect(reason)}"
    end
  end

  def get_latest_subscription(resp) when is_map(resp) do
    items = resp["latest_receipt_info"] || get_in(resp, ["receipt", "in_app"]) || []

    items
    |> Enum.filter(fn item ->
      exp = item["expires_date_ms"]
      is_binary(exp) and Regex.match?(~r/^\d{1,16}$/, exp)
    end)
    |> Enum.max_by(&String.to_integer(&1["expires_date_ms"]), fn -> nil end)
  end

  def is_subscription_active?(sub, now_ms \\ System.system_time(:millisecond)) when is_map(sub) do
    exp = sub["expires_date_ms"]
    canceled = sub["cancellation_date"] || sub["cancellation_date_ms"]

    cond do
      canceled not in [nil, ""] -> false
      not (is_binary(exp) and Regex.match?(~r/^\d{1,16}$/, exp)) -> false
      true -> String.to_integer(exp) > now_ms
    end
  end

  def get_auto_renew_status(resp, orig_tx_id) when is_map(resp) do
    case Enum.find(
           resp["pending_renewal_info"] || [],
           &(&1["original_transaction_id"] == orig_tx_id)
         ) do
      %{"auto_renew_status" => "1"} -> true
      %{"auto_renew_status" => "0"} -> false
      _ -> nil
    end
  end

  def normalize_subscription(sub, renewal_resp \\ nil, now_ms \\ System.system_time(:millisecond)) do
    active = is_subscription_active?(sub, now_ms)
    canceled = (sub["cancellation_date"] || sub["cancellation_date_ms"]) not in [nil, ""]

    status =
      cond do
        canceled -> "canceled"
        active and sub["is_trial_period"] == "true" -> "trialing"
        active -> "active"
        true -> "expired"
      end

    auto_renew =
      if is_map(renewal_resp),
        do: get_auto_renew_status(renewal_resp, sub["original_transaction_id"])

    Helpers.compact(%{
      "provider" => "apple",
      "subscriptionId" => sub["original_transaction_id"],
      "productId" => sub["product_id"],
      "status" => status,
      "willRenew" => if(is_boolean(auto_renew), do: auto_renew, else: active),
      "currentPeriodStart" => parse_ms(sub["purchase_date_ms"]),
      "currentPeriodEnd" => parse_ms(sub["expires_date_ms"]),
      "canceledAt" => parse_ms(sub["cancellation_date_ms"])
    })
  end

  defp parse_ms(s) when is_binary(s) do
    case Integer.parse(s) do
      {n, ""} -> n
      _ -> nil
    end
  end

  defp parse_ms(n) when is_integer(n), do: n
  defp parse_ms(_), do: nil

  def verify_receipt(opts \\ [], receipt, product_id) do
    resp = verify_receipt_raw(opts, receipt, false)
    now_ms = opts[:now_ms] || System.system_time(:millisecond)

    if resp["status"] == 0 do
      sub = get_latest_subscription(resp)

      if sub && sub["product_id"] == product_id && is_subscription_active?(sub, now_ms) do
        exp_ms = String.to_integer(sub["expires_date_ms"])
        auto = get_auto_renew_status(resp, sub["original_transaction_id"])

        %{
          "productId" => product_id,
          "transactionId" => sub["original_transaction_id"],
          "expiresAt" => DateTime.from_unix!(exp_ms, :millisecond) |> DateTime.to_iso8601(),
          "autoRenews" => if(is_boolean(auto), do: auto, else: true),
          "data" => sub
        }
      end
    end
  rescue
    e in Molecule.EmailsInbound.Helpers.Error ->
      if e.error_key == "config.notConfigured", do: reraise(e, __STACKTRACE__), else: nil

    _ ->
      nil
  end

  def decode_and_verify_jws(signed_payload, trusted_root_der, opts \\ []) do
    parts = String.split(signed_payload || "", ".")

    if length(parts) != 3 do
      raise RuntimeError, "Malformed JWS: expected 3 dot-separated parts, got #{length(parts)}."
    end

    [h_b64, p_b64, s_b64] = parts

    header =
      with {:ok, raw} <- Crypto.base64url_decode(h_b64),
           {:ok, map} when is_map(map) <- Jason.decode(raw) do
        map
      else
        _ -> raise RuntimeError, "Malformed JWS header."
      end

    if header["alg"] != "ES256" do
      raise RuntimeError, ~s|Unsupported JWS alg "#{header["alg"]}" — only ES256 is trusted.|
    end

    x5c = header["x5c"]

    unless is_list(x5c) and length(x5c) in [2, 3] do
      if is_list(x5c) and x5c != [],
        do: raise(RuntimeError, "Missing App Store signing chain."),
        else: raise(RuntimeError, "JWS header is missing an x5c certificate chain.")
    end

    now_sec = opts[:now_seconds] || System.system_time(:second)
    check_apple_oids = Keyword.get(opts, :check_apple_oids, true)

    decoded_chain =
      x5c
      |> Enum.with_index()
      |> Enum.map(fn {cert_b64, idx} ->
        if not is_binary(cert_b64) or byte_size(cert_b64) > 16_384 do
          raise RuntimeError, "JWS x5c[#{idx}] is not a valid X.509 certificate."
        end

        with {:ok, der} <- Base.decode64(cert_b64),
             cert <- :public_key.pkix_decode_cert(der, :otp) do
          {der, cert, idx}
        else
          _ -> raise RuntimeError, "JWS x5c[#{idx}] is not a valid X.509 certificate."
        end
      end)

    root_cert = :public_key.pkix_decode_cert(trusted_root_der, :otp)
    [{_leaf_der, leaf, 0}, {_inter_der, inter, 1} | maybe_root] = decoded_chain

    # Validity checks on leaf, intermediate, and trusted root
    Enum.each([{leaf, 0}, {inter, 1}, {root_cert, 2}], fn {c, idx} ->
      unless cert_valid_at?(c, now_sec) do
        raise RuntimeError, "JWS x5c[#{idx}] (cert) is expired or not yet valid."
      end
    end)

    # Optional supplied root must byte-match trusted root
    case maybe_root do
      [{supplied_root_der, _, _}] when supplied_root_der != trusted_root_der ->
        raise RuntimeError,
              "JWS certificate chain does not terminate at the trusted root CA — refusing to trust the payload."

      _ ->
        :ok
    end

    # Chain signature verification: leaf signed by inter, inter signed by trusted root
    unless :public_key.pkix_verify(elem(hd(decoded_chain), 0), cert_public_key(inter)) do
      raise RuntimeError, "JWS certificate chain is broken between x5c[0] and x5c[1]."
    end

    unless :public_key.pkix_verify(elem(Enum.at(decoded_chain, 1), 0), cert_public_key(root_cert)) do
      raise RuntimeError,
            "JWS certificate chain does not terminate at the trusted root CA — refusing to trust the payload."
    end

    # Extension checks
    unless check_cert_usage(
             leaf,
             false,
             :digitalSignature,
             if(check_apple_oids, do: @apple_leaf_oid)
           ) and
             check_cert_usage(
               inter,
               true,
               :keyCertSign,
               if(check_apple_oids, do: @apple_inter_oid)
             ) and
             check_cert_usage(root_cert, true, :keyCertSign, nil) do
      raise RuntimeError, "The App Store signing certificate lacks the required trust purpose."
    end

    # Leaf must be EC P-256
    leaf_pub = cert_public_key(leaf)

    case leaf_pub do
      {{:ECPoint, _}, {:namedCurve, @p256_curve_oid}} ->
        :ok

      _ ->
        raise RuntimeError, "The App Store signing certificate must use the P-256 curve."
    end

    # Verify IEEE-P1363 ES256 signature
    sig_ok? =
      with {:ok, raw_sig} when byte_size(raw_sig) == 64 <- Crypto.base64url_decode(s_b64) do
        der_sig = Crypto.p1363_to_der_p256(raw_sig)
        :public_key.verify(h_b64 <> "." <> p_b64, :sha256, der_sig, leaf_pub)
      else
        _ -> false
      end

    unless sig_ok? do
      raise RuntimeError, "JWS signature does not verify against the leaf certificate public key."
    end

    {:ok, payload_raw} = Crypto.base64url_decode(p_b64)
    Jason.decode!(payload_raw)
  end

  defp cert_tbs({:OTPCertificate, tbs, _, _}), do: tbs

  defp cert_public_key(cert) do
    {:OTPTBSCertificate, _, _, _, _, _, _, _, {:OTPSubjectPublicKeyInfo, alg, key}, _, _, _} =
      cert_tbs(cert)

    case {alg, key} do
      {{:PublicKeyAlgorithm, _, {:namedCurve, oid}}, {:ECPoint, _} = pt} ->
        {pt, {:namedCurve, oid}}

      {_, k} ->
        k
    end
  end

  defp cert_valid_at?(cert, now_sec) do
    {:OTPTBSCertificate, _, _, _, _, _, {:Validity, not_before, not_after}, _, _, _, _, _} =
      cert_tbs(cert)

    nb = asn1_time_to_unix(not_before)
    na = asn1_time_to_unix(not_after)
    now_sec >= nb and now_sec <= na
  end

  defp asn1_time_to_unix({:utcTime, chars}) do
    s = to_string(chars)
    yy = String.to_integer(binary_part(s, 0, 2))
    year = if yy >= 50, do: 1900 + yy, else: 2000 + yy
    mo = String.to_integer(binary_part(s, 2, 2))
    da = String.to_integer(binary_part(s, 4, 2))
    ho = String.to_integer(binary_part(s, 6, 2))
    mi = String.to_integer(binary_part(s, 8, 2))
    se = String.to_integer(binary_part(s, 10, 2))
    {:ok, dt} = NaiveDateTime.new(year, mo, da, ho, mi, se)
    DateTime.from_naive!(dt, "Etc/UTC") |> DateTime.to_unix(:second)
  end

  defp asn1_time_to_unix({:generalTime, chars}) do
    s = to_string(chars)
    year = String.to_integer(binary_part(s, 0, 4))
    mo = String.to_integer(binary_part(s, 4, 2))
    da = String.to_integer(binary_part(s, 6, 2))
    ho = String.to_integer(binary_part(s, 8, 2))
    mi = String.to_integer(binary_part(s, 10, 2))
    se = String.to_integer(binary_part(s, 12, 2))
    {:ok, dt} = NaiveDateTime.new(year, mo, da, ho, mi, se)
    DateTime.from_naive!(dt, "Etc/UTC") |> DateTime.to_unix(:second)
  end

  defp check_cert_usage(cert, expected_ca, required_usage, required_oid) do
    {:OTPTBSCertificate, _, _, _, _, _, _, _, _, _, _, exts} = cert_tbs(cert)
    exts = if is_list(exts), do: exts, else: []

    ca_ok =
      case Enum.find(exts, fn {:Extension, oid, _, _} -> oid == @basic_constraints_oid end) do
        {:Extension, _, _, {:BasicConstraints, ca, _}} -> ca == expected_ca
        nil -> not expected_ca
        _ -> false
      end

    ku_ok =
      case Enum.find(exts, fn {:Extension, oid, _, _} -> oid == @key_usage_oid end) do
        {:Extension, _, _, usages} when is_list(usages) -> required_usage in usages
        _ -> false
      end

    oid_ok =
      is_nil(required_oid) or
        Enum.any?(exts, fn {:Extension, oid, _, _} -> oid == required_oid end)

    ca_ok and ku_ok and oid_ok
  end

  def map_notification_type(type) do
    case type do
      t
      when t in ~w(SUBSCRIBED DID_RENEW DID_CHANGE_RENEWAL_STATUS DID_CHANGE_RENEWAL_PREF OFFER_REDEEMED PRICE_INCREASE RENEWAL_EXTENDED REFUND_REVERSED INITIAL_BUY INTERACTIVE_RENEWAL DID_RECOVER PRICE_INCREASE_CONSENT) ->
        "renewed"

      t when t in ~w(DID_FAIL_TO_RENEW EXPIRED GRACE_PERIOD_EXPIRED) ->
        "expired"

      t when t in ~w(CANCEL REVOKE) ->
        "canceled"

      "REFUND" ->
        "refund"

      other ->
        String.downcase(to_string(other || ""))
    end
  end

  def parse_v2_notification(opts \\ [], signed_payload, trusted_root_der) do
    payload = decode_and_verify_jws(signed_payload, trusted_root_der, opts)
    notif_type = payload["notificationType"]

    if notif_type in ["TEST", "CONSUMPTION_REQUEST"] do
      nil
    else
      data = payload["data"] || %{}
      expected_bundle = bundle_id(opts)

      if expected_bundle in [nil, ""] or data["bundleId"] != expected_bundle do
        raise RuntimeError, "Notification bundleId does not match configured APPLE_IAP_BUNDLE_ID."
      end

      env = data["environment"]

      unless env == "Production" or (env == "Sandbox" and allow_sandbox?(opts)) do
        raise RuntimeError, "Sandbox receipts are not accepted."
      end

      tx = decode_and_verify_jws(data["signedTransactionInfo"], trusted_root_der, opts)

      if tx["bundleId"] != expected_bundle or tx["environment"] != env do
        raise RuntimeError, "Signed transaction bundle/environment mismatch."
      end

      event_type = map_notification_type(notif_type)
      now_ms = opts[:now_ms] || System.system_time(:millisecond)
      exp_ms = tx["expiresDate"]
      revoked? = tx["revocationDate"] != nil

      if event_type == "renewed" and (revoked? or (is_integer(exp_ms) and exp_ms <= now_ms)) do
        raise RuntimeError, "Inconsistent renewed notification state."
      end

      if event_type == "expired" and is_integer(exp_ms) and exp_ms > now_ms do
        raise RuntimeError, "Inconsistent expired notification state."
      end

      auto_renews =
        case data["signedRenewalInfo"] do
          s when is_binary(s) ->
            try do
              renewal = decode_and_verify_jws(s, trusted_root_der, opts)
              renewal["autoRenewStatus"] == 1
            rescue
              _ -> nil
            end

          _ ->
            nil
        end

      Helpers.compact(%{
        "transactionId" => tx["originalTransactionId"],
        "productId" => tx["productId"],
        "type" => event_type,
        "expiresAt" =>
          if(is_integer(exp_ms),
            do: DateTime.from_unix!(exp_ms, :millisecond) |> DateTime.to_iso8601()
          ),
        "autoRenews" => auto_renews
      })
    end
  end

  def parse_notification(opts \\ [], body) when is_map(body) do
    cond do
      is_binary(body["signedPayload"]) ->
        root_der =
          opts[:trusted_root_der] ||
            raise(RuntimeError, "trusted_root_der required for V2 verification")

        parse_v2_notification(opts, body["signedPayload"], root_der)

      is_binary(body["notification_type"]) ->
        notif_type = body["notification_type"]

        if notif_type in ["TEST", "CONSUMPTION_REQUEST"] do
          nil
        else
          latest = get_in(body, ["unified_receipt", "latest_receipt"]) || body["latest_receipt"]
          resp = verify_receipt_raw(opts, latest, false)

          if resp["status"] != 0,
            do: raise(RuntimeError, "Apple V1 notification receipt verification failed.")

          sub = get_latest_subscription(resp)
          if is_nil(sub), do: raise(RuntimeError, "No subscription found in verified receipt.")
          event_type = map_notification_type(notif_type)
          now_ms = opts[:now_ms] || System.system_time(:millisecond)
          active? = is_subscription_active?(sub, now_ms)

          if event_type == "renewed" and not active?,
            do: raise(RuntimeError, "Inconsistent V1 renewed state.")

          exp_ms = String.to_integer(sub["expires_date_ms"])
          auto = get_auto_renew_status(resp, sub["original_transaction_id"])

          Helpers.compact(%{
            "transactionId" => sub["original_transaction_id"],
            "productId" => sub["product_id"],
            "type" => event_type,
            "expiresAt" => DateTime.from_unix!(exp_ms, :millisecond) |> DateTime.to_iso8601(),
            "autoRenews" => if(is_boolean(auto), do: auto, else: active?)
          })
        end

      true ->
        nil
    end
  end
end

defmodule Molecule.Payments.Capture do
  @moduledoc "In-memory deterministic payment & Stripe-webhook simulator for development and testing."
  use Agent
  alias Molecule.Payments.Helpers

  @signature_header "stripe-signature"
  @default_webhook_secret "whsec_capture_dev_secret"
  @default_tolerance_seconds 300
  @checkout_reuse_window_ms 300_000

  defmodule PaymentsCaptureError do
    defexception [:message, :error_key, :status_code]
  end

  def signature_header, do: @signature_header
  def default_webhook_secret, do: @default_webhook_secret
  def default_webhook_tolerance_seconds, do: @default_tolerance_seconds

  def start_link(opts \\ []) do
    state = initial_state(opts)
    Agent.start_link(fn -> state end, Keyword.take(opts, [:name]))
  end

  defp initial_state(opts) do
    %{
      opts: opts,
      provider_name: Keyword.get(opts, :provider_name, "stripe"),
      auto_complete_checkout: Keyword.get(opts, :auto_complete_checkout, true),
      webhook_secret:
        opts[:webhook_secret] || System.get_env("PAYMENTS_CAPTURE_WEBHOOK_SECRET") ||
          @default_webhook_secret,
      tolerance: Keyword.get(opts, :webhook_tolerance_seconds, @default_tolerance_seconds),
      counters: %{},
      customers: %{},
      sessions: %{},
      subscriptions: %{},
      setup_intents: %{},
      payment_methods: %{},
      refunds: [],
      portal_sessions: [],
      webhook_deliveries: []
    }
  end

  defp next_id(state, prefix) do
    n = Map.get(state.counters, prefix, 0) + 1
    id = "#{prefix}_capture_" <> String.pad_leading(Integer.to_string(n), 6, "0")
    {id, put_in(state.counters[prefix], n)}
  end

  defp now_ms(state) do
    case state.opts[:now_ms] do
      fun when is_function(fun, 0) -> fun.()
      n when is_integer(n) -> n
      _ -> System.system_time(:millisecond)
    end
  end

  def verify_receipt(_pid, _receipt, _product_id) do
    raise PaymentsCaptureError,
      error_key: "payments.capture.unsupported",
      status_code: 501,
      message: "Payments capture provider does not support receipt verification."
  end

  def verify_purchase(_pid, _receipt, _product_id) do
    raise PaymentsCaptureError,
      error_key: "payments.capture.unsupported",
      status_code: 501,
      message: "Payments capture provider does not support purchase verification."
  end

  def parse_notification(_pid, _body) do
    raise PaymentsCaptureError,
      error_key: "payments.capture.unsupported",
      status_code: 501,
      message: "Payments capture provider does not support server notifications."
  end

  def clear(pid), do: Agent.update(pid, &initial_state(&1.opts))

  def get_captured(pid) do
    Agent.get(pid, fn s ->
      %{
        "customers" => Map.values(s.customers),
        "checkoutSessions" => Map.values(s.sessions),
        "subscriptions" => Map.values(s.subscriptions),
        "setupIntents" => Map.values(s.setup_intents),
        "paymentMethods" => Map.values(s.payment_methods),
        "refunds" => Enum.reverse(s.refunds),
        "portalSessions" => Enum.reverse(s.portal_sessions),
        "webhookDeliveries" => Enum.reverse(s.webhook_deliveries)
      }
    end)
  end

  def normalize_capture_status(status) do
    case status do
      "active" -> "active"
      "trialing" -> "trialing"
      "canceled" -> "canceled"
      "past_due" -> "past_due"
      "paused" -> "paused"
      "incomplete" -> "pending"
      "incomplete_expired" -> "expired"
      _ -> "unknown"
    end
  end

  def map_capture_event_type(type) do
    case type do
      "customer.subscription.created" ->
        "created"

      t
      when t in ["customer.subscription.updated", "customer.subscription.resumed", "invoice.paid"] ->
        "renewed"

      "customer.subscription.deleted" ->
        "canceled"

      "customer.subscription.paused" ->
        "paused"

      "invoice.payment_failed" ->
        "billing_issue"

      "charge.refunded" ->
        "refund"

      other ->
        other
    end
  end

  def update_subscription(pid, params) do
    user_id = Helpers.field(params, :userId)
    new_prod = Helpers.field(params, :newProductId)
    qty = max(1, trunc(Helpers.field(params, :quantity) || 1))

    Agent.get_and_update(pid, fn state ->
      now = now_ms(state)

      existing =
        state.subscriptions
        |> Map.values()
        |> Enum.find(&(&1["userId"] == user_id))

      cond do
        existing && existing["status"] in ["active", "trialing"] ->
          updated =
            Map.merge(existing, %{
              "productId" => new_prod,
              "priceId" => new_prod,
              "quantity" => qty
            })

          state = put_in(state.subscriptions[updated["id"]], updated)
          {%{"updated" => true, "subscription" => updated}, state}

        existing && existing["status"] not in ["canceled", "incomplete_expired"] ->
          {%{"updated" => false}, state}

        true ->
          reusable =
            state.sessions
            |> Map.values()
            |> Enum.find(fn cs ->
              cs["userId"] == user_id and cs["priceId"] == new_prod and cs["status"] == "open" and
                now - cs["createdAtMs"] < @checkout_reuse_window_ms
            end)

          if reusable do
            {%{
               "updated" => false,
               "checkoutUrl" => reusable["url"],
               "sessionId" => reusable["id"]
             }, state}
          else
            {cus_id, state} =
              case Enum.find(state.customers, fn {_, c} -> c["userId"] == user_id end) do
                {id, _} ->
                  {id, state}

                nil ->
                  {id, st} = next_id(state, "cus")
                  {id, put_in(st.customers[id], %{"id" => id, "userId" => user_id})}
              end

            {cs_id, state} = next_id(state, "cs")

            urls =
              Molecule.Payments.resolve_checkout_redirect_urls(
                %{provider: state.provider_name, sessionIdToken: cs_id},
                state.opts[:env] || System.get_env()
              )

            session = %{
              "id" => cs_id,
              "customerId" => cus_id,
              "userId" => user_id,
              "priceId" => new_prod,
              "quantity" => qty,
              "status" => "open",
              "url" => urls.successUrl,
              "cancelUrl" => urls.cancelUrl,
              "createdAtMs" => now,
              "subscriptionId" => nil
            }

            state = put_in(state.sessions[cs_id], session)

            state =
              if state.auto_complete_checkout do
                do_complete_checkout(state, cs_id, "paid")
              else
                state
              end

            {%{"updated" => false, "checkoutUrl" => session["url"], "sessionId" => cs_id}, state}
          end
      end
    end)
  end

  def complete_checkout(pid, session_id, opts \\ %{}) do
    outcome = Helpers.field(opts, :outcome) || "paid"

    Agent.get_and_update(pid, fn state ->
      unless Map.has_key?(state.sessions, session_id) do
        raise PaymentsCaptureError,
          error_key: "payments.capture.notFound",
          status_code: 404,
          message: "Checkout session not found: #{session_id}"
      end

      state = do_complete_checkout(state, session_id, outcome)
      {state.sessions[session_id], state}
    end)
  end

  defp do_complete_checkout(state, session_id, "declined") do
    put_in(state.sessions[session_id]["status"], "expired")
  end

  defp do_complete_checkout(state, session_id, "paid") do
    session = state.sessions[session_id]
    now_sec = div(now_ms(state), 1000)
    {sub_id, state} = next_id(state, "sub")

    sub = %{
      "id" => sub_id,
      "customerId" => session["customerId"],
      "userId" => session["userId"],
      "productId" => session["priceId"],
      "priceId" => session["priceId"],
      "quantity" => session["quantity"],
      "status" => "active",
      "currentPeriodStart" => now_sec,
      "currentPeriodEnd" => now_sec + 30 * 86_400,
      "cancelAtPeriodEnd" => false
    }

    state
    |> put_in([:subscriptions, sub_id], sub)
    |> put_in([:sessions, session_id, "status"], "complete")
    |> put_in([:sessions, session_id, "subscriptionId"], sub_id)
  end

  def verify_subscription(pid, id) do
    Agent.get(pid, fn state ->
      now = now_ms(state)

      {sub, via_cs?} =
        cond do
          String.starts_with?(id, "cs_") ->
            cs = state.sessions[id]
            sub = cs && cs["subscriptionId"] && state.subscriptions[cs["subscriptionId"]]
            {sub, true}

          true ->
            {state.subscriptions[id], false}
        end

      if sub && sub["status"] in ["active", "trialing"] && sub["currentPeriodEnd"] * 1000 > now do
        %{
          "productId" => sub["productId"],
          "priceId" => sub["priceId"],
          "transactionId" => sub["id"],
          "expiresAt" =>
            DateTime.from_unix!(sub["currentPeriodEnd"], :second) |> DateTime.to_iso8601(),
          "autoRenews" => not sub["cancelAtPeriodEnd"],
          "data" => %{
            "customerId" => sub["customerId"],
            "viaCheckoutSession" => via_cs?
          }
        }
      end
    end)
  end

  def cancel_subscription(pid, params) do
    user_id = Helpers.field(params, :userId)
    sub_id = Helpers.field(params, :subscriptionId)

    Agent.get_and_update(pid, fn state ->
      sub =
        if sub_id,
          do: state.subscriptions[sub_id],
          else:
            Enum.find(
              Map.values(state.subscriptions),
              &(&1["userId"] == user_id and &1["status"] in ["active", "trialing"])
            )

      if sub do
        updated = Map.put(sub, "cancelAtPeriodEnd", true)
        {true, put_in(state.subscriptions[sub["id"]], updated)}
      else
        {false, state}
      end
    end)
  end

  def create_portal_session(pid, params) do
    Agent.get_and_update(pid, fn state ->
      {bps_id, state} = next_id(state, "bps")

      ret =
        Helpers.field(params, :returnUrl) ||
          Molecule.Payments.resolve_billing_portal_return_url(
            nil,
            state.opts[:env] || System.get_env()
          )

      rec = %{
        "id" => bps_id,
        "userId" => Helpers.field(params, :userId),
        "url" => "#{ret}?portal=#{bps_id}"
      }

      {rec, update_in(state.portal_sessions, &[rec | &1])}
    end)
  end

  def create_setup_intent(pid, params) do
    Agent.get_and_update(pid, fn state ->
      {seti_id, state} = next_id(state, "seti")

      rec = %{
        "id" => seti_id,
        "customerId" => Helpers.field(params, :customerId),
        "clientSecret" => "#{seti_id}_secret",
        "status" => "requires_payment_method"
      }

      {rec, put_in(state.setup_intents[seti_id], rec)}
    end)
  end

  def confirm_setup_intent(pid, seti_id, card \\ %{}) do
    Agent.get_and_update(pid, fn state ->
      si = state.setup_intents[seti_id]

      unless si do
        raise PaymentsCaptureError,
          error_key: "payments.capture.notFound",
          status_code: 404,
          message: "SetupIntent not found"
      end

      {pm_id, state} = next_id(state, "pm")

      pm = %{
        "id" => pm_id,
        "customerId" => si["customerId"],
        "brand" => Helpers.field(card, :brand) || "visa",
        "last4" => Helpers.field(card, :last4) || "4242",
        "expMonth" => Helpers.field(card, :expMonth) || 12,
        "expYear" => Helpers.field(card, :expYear) || 2030
      }

      state =
        state
        |> put_in([:payment_methods, pm_id], pm)
        |> put_in([:setup_intents, seti_id, "status"], "succeeded")
        |> put_in([:setup_intents, seti_id, "paymentMethodId"], pm_id)

      {pm, state}
    end)
  end

  def get_payment_method(pid, pm_id), do: Agent.get(pid, & &1.payment_methods[pm_id])

  def detach_payment_method(pid, pm_id) do
    Agent.get_and_update(pid, fn state ->
      if Map.has_key?(state.payment_methods, pm_id),
        do: {true, update_in(state.payment_methods, &Map.delete(&1, pm_id))},
        else: {false, state}
    end)
  end

  def renew_subscription(pid, sub_id) do
    Agent.get_and_update(pid, fn state ->
      sub = state.subscriptions[sub_id]

      unless sub,
        do:
          raise(PaymentsCaptureError,
            error_key: "payments.capture.notFound",
            status_code: 404,
            message: "Subscription not found"
          )

      updated = %{
        sub
        | "currentPeriodStart" => sub["currentPeriodEnd"],
          "currentPeriodEnd" => sub["currentPeriodEnd"] + 30 * 86_400,
          "status" => "active"
      }

      {updated, put_in(state.subscriptions[sub_id], updated)}
    end)
  end

  def fail_renewal(pid, sub_id) do
    Agent.get_and_update(pid, fn state ->
      sub = state.subscriptions[sub_id]

      unless sub,
        do:
          raise(PaymentsCaptureError,
            error_key: "payments.capture.notFound",
            status_code: 404,
            message: "Subscription not found"
          )

      updated = %{
        sub
        | "currentPeriodStart" => sub["currentPeriodEnd"],
          "currentPeriodEnd" => sub["currentPeriodEnd"] + 30 * 86_400,
          "status" => "past_due"
      }

      {updated, put_in(state.subscriptions[sub_id], updated)}
    end)
  end

  def refund(pid, params) do
    sub_id = Helpers.field(params, :subscriptionId)
    cancel? = Helpers.field(params, :cancelSubscription) != false

    Agent.get_and_update(pid, fn state ->
      sub = state.subscriptions[sub_id]

      unless sub,
        do:
          raise(PaymentsCaptureError,
            error_key: "payments.capture.notFound",
            status_code: 404,
            message: "Subscription not found"
          )

      {re_id, state} = next_id(state, "re")

      rec = %{
        "id" => re_id,
        "subscriptionId" => sub_id,
        "amount" => Helpers.field(params, :amount),
        "reason" => Helpers.field(params, :reason)
      }

      state = update_in(state.refunds, &[rec | &1])

      state =
        if cancel?, do: put_in(state.subscriptions[sub_id]["status"], "canceled"), else: state

      {rec, state}
    end)
  end

  def build_webhook_request(pid, params) do
    Agent.get_and_update(pid, fn state ->
      {evt_id, state} = next_id(state, "evt")
      sub_id = Helpers.field(params, :subscriptionId)
      cs_id = Helpers.field(params, :checkoutSessionId)

      obj =
        Helpers.field(params, :object) || (sub_id && state.subscriptions[sub_id]) ||
          (cs_id && state.sessions[cs_id]) || %{}

      type = Helpers.field(params, :type)
      signed_at = Helpers.field(params, :signedAt) || div(now_ms(state), 1000)
      secret = Helpers.field(params, :secret) || state.webhook_secret

      body = Jason.encode!(%{"id" => evt_id, "type" => type, "data" => %{"object" => obj}})
      sig = Helpers.sign_stripe_webhook(body, secret, signed_at)
      {%{"headers" => %{@signature_header => sig}, "body" => body}, state}
    end)
  end

  def handle_webhook_event(pid, req) do
    headers = Helpers.field(req, :headers) || %{}
    raw_body = Helpers.field(req, :rawBody) || Helpers.field(req, :body) || ""
    raw_str = if is_binary(raw_body), do: raw_body, else: Jason.encode!(raw_body)

    Agent.get_and_update(pid, fn state ->
      node_env = state.opts[:node_env] || System.get_env("NODE_ENV")

      if node_env == "production" and state.webhook_secret == @default_webhook_secret do
        raise RuntimeError,
              "Refusing to verify capture webhook with default dev secret in production."
      end

      sig = Helpers.header(headers, @signature_header)
      now_sec = div(now_ms(state), 1000)

      unless Helpers.verify_stripe_webhook(
               sig,
               raw_str,
               state.webhook_secret,
               state.tolerance,
               now_sec
             ) do
        raise RuntimeError, "Invalid capture webhook signature."
      end

      event = Jason.decode!(raw_str)
      mapped_type = map_capture_event_type(event["type"])
      obj = get_in(event, ["data", "object"]) || %{}

      delivery = %{"id" => event["id"], "type" => event["type"], "mappedType" => mapped_type}
      state = update_in(state.webhook_deliveries, &[delivery | &1])

      result =
        Helpers.compact(%{
          "type" => mapped_type,
          "transactionId" => obj["id"],
          "productId" => obj["productId"] || obj["priceId"],
          "customerId" => obj["customerId"],
          "status" => if(obj["status"], do: normalize_capture_status(obj["status"]))
        })

      {result, state}
    end)
  end
end

defmodule Molecule.Payments.Google do
  @moduledoc "Google Play Billing Android Publisher v3 receipt verification and RTDN webhook parsing."
  alias Molecule.OAuth.Crypto
  alias Molecule.Payments.Helpers

  @default_api_base "https://androidpublisher.googleapis.com/androidpublisher/v3"
  @default_token_uri "https://oauth2.googleapis.com/token"
  @scope "https://www.googleapis.com/auth/androidpublisher"

  @sub_event_map %{
    1 => "renewed",
    2 => "renewed",
    3 => "unsubscribed",
    4 => "renewed",
    5 => "on_hold",
    6 => "grace_period",
    7 => "renewed",
    8 => "price_change",
    9 => "deferred",
    10 => "paused",
    11 => "paused",
    12 => "revoked",
    13 => "expired"
  }

  def provider_name, do: "google"
  def verify_flow, do: "receipt"
  def notification_flow, do: "server-notification"

  defp resolve_service_account!(opts) do
    raw = opts[:service_key_object] || System.get_env("GOOGLE_API_SERVICE_KEY_OBJECT")

    if raw in [nil, ""] do
      Helpers.config_not_configured!("GOOGLE_API_SERVICE_KEY_OBJECT", "payments")
    end

    case raw do
      m when is_map(m) ->
        m

      s when is_binary(s) ->
        case Jason.decode(s) do
          {:ok, m} when is_map(m) ->
            m

          _ ->
            raise ArgumentError,
                  "Error parsing Google API service key object: GOOGLE_API_SERVICE_KEY_OBJECT is set but is not valid JSON."
        end
    end
  end

  defp package_name!(opts) do
    pkg = opts[:package_name] || System.get_env("GOOGLE_PLAY_PACKAGE_NAME")

    if pkg in [nil, ""],
      do: Helpers.config_not_configured!("GOOGLE_PLAY_PACKAGE_NAME", "payments")

    pkg
  end

  defp access_token(opts) do
    case opts[:access_token] do
      t when is_binary(t) and t != "" ->
        t

      _ ->
        sa = resolve_service_account!(opts)
        now_sec = div(opts[:now_ms] || System.system_time(:millisecond), 1000)
        token_uri = sa["token_uri"] || opts[:token_uri] || @default_token_uri

        header = %{"alg" => "RS256", "typ" => "JWT"}

        claims = %{
          "iss" => sa["client_email"],
          "scope" => @scope,
          "aud" => token_uri,
          "iat" => now_sec,
          "exp" => now_sec + 3600
        }

        h = Crypto.base64url_encode(Jason.encode!(header))
        p = Crypto.base64url_encode(Jason.encode!(claims))
        signing_input = h <> "." <> p
        [entry | _] = :public_key.pem_decode(String.replace(sa["private_key"], "\\n", "\n"))
        priv_key = :public_key.pem_entry_decode(entry)
        sig = :public_key.sign(signing_input, :sha256, priv_key)
        jwt = signing_input <> "." <> Crypto.base64url_encode(sig)

        req_opts =
          [
            method: :post,
            url: token_uri,
            form: [grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt],
            retry: false,
            redirect: false
          ]
          |> Keyword.merge(Keyword.take(opts, [:plug]))
          |> Molecule.Services.connection()

        {:ok, %{status: status, body: body}} = Req.request(req_opts)

        if status not in 200..299,
          do: raise(RuntimeError, "Google OAuth token exchange failed (#{status})")

        body["access_token"]
    end
  end

  defp api_request(opts, method, path, body \\ nil) do
    token = access_token(opts)
    base = String.trim_trailing(opts[:api_base_url] || @default_api_base, "/")

    req_opts =
      [
        method: method,
        url: base <> path,
        headers: [{"authorization", "Bearer " <> token}, {"accept", "application/json"}],
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o -> if body != nil, do: Keyword.put(o, :json, body), else: o end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: resp}} when status in 200..299 -> resp
      {:ok, %{status: status}} -> raise RuntimeError, "Google Play API error (#{status})"
      {:error, reason} -> raise RuntimeError, "Google Play API request failed: #{inspect(reason)}"
    end
  end

  def verify_subscription(opts \\ [], purchase_token) do
    pkg = package_name!(opts)

    api_request(
      opts,
      :get,
      "/applications/#{URI.encode_www_form(pkg)}/purchases/subscriptionsv2/tokens/#{URI.encode_www_form(purchase_token)}"
    )
  end

  def verify_product(opts \\ [], product_id, purchase_token) do
    pkg = package_name!(opts)

    api_request(
      opts,
      :get,
      "/applications/#{URI.encode_www_form(pkg)}/purchases/products/#{URI.encode_www_form(product_id)}/tokens/#{URI.encode_www_form(purchase_token)}"
    )
  end

  def acknowledge_subscription(opts \\ [], subscription_id, purchase_token) do
    pkg = package_name!(opts)

    api_request(
      opts,
      :post,
      "/applications/#{URI.encode_www_form(pkg)}/purchases/subscriptions/#{URI.encode_www_form(subscription_id)}/tokens/#{URI.encode_www_form(purchase_token)}:acknowledge",
      %{}
    )
  end

  def acknowledge_product(opts \\ [], product_id, purchase_token) do
    pkg = package_name!(opts)

    api_request(
      opts,
      :post,
      "/applications/#{URI.encode_www_form(pkg)}/purchases/products/#{URI.encode_www_form(product_id)}/tokens/#{URI.encode_www_form(purchase_token)}:acknowledge",
      %{}
    )
  end

  def is_subscription_active?(sub) when is_map(sub) do
    sub["subscriptionState"] in [
      "SUBSCRIPTION_STATE_ACTIVE",
      "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
    ]
  end

  def normalize_subscription(sub, product_id \\ nil) when is_map(sub) do
    status =
      case sub["subscriptionState"] do
        "SUBSCRIPTION_STATE_PENDING" -> "pending"
        "SUBSCRIPTION_STATE_ACTIVE" -> "active"
        "SUBSCRIPTION_STATE_PAUSED" -> "paused"
        "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" -> "active"
        "SUBSCRIPTION_STATE_ON_HOLD" -> "past_due"
        "SUBSCRIPTION_STATE_CANCELED" -> "canceled"
        "SUBSCRIPTION_STATE_EXPIRED" -> "expired"
        _ -> "unknown"
      end

    items = sub["lineItems"] || []

    line_item =
      if(product_id, do: Enum.find(items, &(&1["productId"] == product_id))) || List.first(items) ||
        %{}

    exp_ms =
      case line_item["expiryTime"] && DateTime.from_iso8601(line_item["expiryTime"]) do
        {:ok, dt, _} -> DateTime.to_unix(dt, :millisecond)
        _ -> nil
      end

    Helpers.compact(%{
      "provider" => "google",
      "subscriptionId" => line_item["latestSuccessfulOrderId"] || sub["latestOrderId"],
      "productId" => line_item["productId"] || product_id,
      "status" => status,
      "willRenew" => get_in(line_item, ["autoRenewingPlan", "autoRenewEnabled"]) == true,
      "currentPeriodEnd" => exp_ms
    })
  end

  def verify_purchase(opts \\ [], receipt, product_id) do
    sub = verify_subscription(opts, receipt)
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    line_item = Enum.find(sub["lineItems"] || [], &(&1["productId"] == product_id))
    state = sub["subscriptionState"]
    tx_id = line_item && (line_item["latestSuccessfulOrderId"] || sub["latestOrderId"])

    with true <- not is_nil(line_item),
         true <-
           state in [
             "SUBSCRIPTION_STATE_ACTIVE",
             "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
             "SUBSCRIPTION_STATE_CANCELED"
           ],
         true <- is_binary(tx_id) and tx_id != "",
         {:ok, exp_dt, _} <- DateTime.from_iso8601(line_item["expiryTime"] || ""),
         true <- DateTime.to_unix(exp_dt, :millisecond) > now_ms do
      if sub["acknowledgementState"] != "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" do
        try do
          acknowledge_subscription(opts, product_id, receipt)
        rescue
          _ -> :ok
        end
      end

      %{
        "productId" => product_id,
        "transactionId" => tx_id,
        "expiresAt" => DateTime.to_iso8601(exp_dt),
        "autoRenews" => get_in(line_item, ["autoRenewingPlan", "autoRenewEnabled"]) == true,
        "data" => %{"customerId" => Helpers.sha256_hex(receipt)}
      }
    else
      _ -> nil
    end
  rescue
    e in Molecule.EmailsInbound.Helpers.Error ->
      if e.error_key == "config.notConfigured", do: reraise(e, __STACKTRACE__), else: nil

    _ ->
      nil
  end

  def parse_notification(opts \\ [], body) when is_map(body) do
    raw_data = get_in(body, ["message", "data"])

    rtdn =
      cond do
        is_map(raw_data) -> raw_data
        is_binary(raw_data) -> raw_data |> Base.decode64!() |> Jason.decode!()
        true -> raise ArgumentError, "Missing Pub/Sub message.data"
      end

    expected_pkg = package_name!(opts)

    if rtdn["packageName"] != expected_pkg do
      raise RuntimeError, "Google RTDN packageName mismatch"
    end

    cond do
      is_map(rtdn["testNotification"]) ->
        nil

      is_map(rtdn["voidedPurchaseNotification"]) ->
        vn = rtdn["voidedPurchaseNotification"]

        if vn["orderId"] in [nil, ""] or vn["purchaseToken"] in [nil, ""],
          do: nil,
          else: %{"transactionId" => vn["orderId"], "type" => "refund"}

      is_map(rtdn["oneTimeProductNotification"]) ->
        on = rtdn["oneTimeProductNotification"]

        type =
          case on["notificationType"] do
            1 -> "purchased"
            2 -> "canceled"
            _ -> nil
          end

        if is_nil(type), do: nil, else: verify_one_time(opts, on, type)

      is_map(rtdn["subscriptionNotification"]) ->
        sn = rtdn["subscriptionNotification"]
        type = Map.get(@sub_event_map, sn["notificationType"])
        if is_nil(type), do: nil, else: verify_rtdn_sub(opts, sn, type)

      true ->
        nil
    end
  end

  defp verify_one_time(opts, on, type) do
    p = verify_product(opts, on["sku"], on["purchaseToken"])
    expected_state = if type == "purchased", do: 0, else: 1

    if p["orderId"] in [nil, ""] or p["purchaseState"] != expected_state do
      raise RuntimeError, "Google one-time purchase verification state mismatch"
    end

    if type == "purchased" and p["acknowledgementState"] != 1 do
      try do
        acknowledge_product(opts, on["sku"], on["purchaseToken"])
      rescue
        _ -> :ok
      end
    end

    %{"transactionId" => p["orderId"], "productId" => on["sku"], "type" => type}
  end

  defp verify_rtdn_sub(opts, sn, type) do
    sub = verify_subscription(opts, sn["purchaseToken"])
    terminal? = type in ["revoked", "expired"]
    entitled? = is_subscription_active?(sub)

    if terminal? == entitled? and terminal? do
      raise RuntimeError, "Google subscription notification state mismatch"
    end

    line_item =
      Enum.find(sub["lineItems"] || [], &(&1["productId"] == sn["subscriptionId"])) ||
        List.first(sub["lineItems"] || []) || %{}

    Helpers.compact(%{
      "transactionId" => line_item["latestSuccessfulOrderId"] || sub["latestOrderId"],
      "productId" => sn["subscriptionId"],
      "customerId" => Helpers.sha256_hex(sn["purchaseToken"]),
      "type" => type,
      "expiresAt" => line_item["expiryTime"],
      "autoRenews" => get_in(line_item, ["autoRenewingPlan", "autoRenewEnabled"]) == true
    })
  end
end

defmodule Molecule.Payments.PayPal do
  @moduledoc "PayPal Subscriptions v1, Orders v2, and Webhook Verification provider."
  alias Molecule.Payments.Helpers

  @default_base_url "https://api-m.sandbox.paypal.com"
  @token_table :molecule_paypal_tokens

  defmodule PayPalApiError do
    defexception [:message, :status, :name, :debug_id]
  end

  def provider_name, do: "paypal"
  def verify_flow, do: "subscription"
  def notification_flow, do: "webhook"
  def default_base_url, do: @default_base_url

  def clear_token_cache do
    if :ets.whereis(@token_table) != :undefined, do: :ets.delete_all_objects(@token_table)
    :ok
  end

  defp ensure_table do
    if :ets.whereis(@token_table) == :undefined do
      try do
        :ets.new(@token_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  def get_base_url(opts \\ []) do
    (opts[:base_url] || System.get_env("PAYPAL_BASE_URL") || @default_base_url)
    |> String.trim_trailing("/")
  end

  defp creds!(opts) do
    id = opts[:client_id] || System.get_env("PAYPAL_CLIENT_ID")
    secret = opts[:client_secret] || System.get_env("PAYPAL_CLIENT_SECRET")
    if id in [nil, ""], do: Helpers.config_not_configured!("PAYPAL_CLIENT_ID", "payments")
    if secret in [nil, ""], do: Helpers.config_not_configured!("PAYPAL_CLIENT_SECRET", "payments")
    {id, secret}
  end

  def get_access_token(opts \\ []) do
    {id, secret} = creds!(opts)
    base = get_base_url(opts)
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    ensure_table()
    cache_key = {base, id, Keyword.get(opts, :instance_key, :default)}

    case :ets.lookup(@token_table, cache_key) do
      [{^cache_key, tok, exp_ms}] when exp_ms > now_ms ->
        tok

      _ ->
        auth = "Basic " <> Base.encode64("#{id}:#{secret}")

        req_opts =
          [
            method: :post,
            url: base <> "/v1/oauth2/token",
            headers: [
              {"authorization", auth},
              {"content-type", "application/x-www-form-urlencoded"}
            ],
            body: "grant_type=client_credentials",
            retry: false,
            redirect: false,
            receive_timeout: opts[:timeout_ms] || 15_000
          ]
          |> Keyword.merge(Keyword.take(opts, [:plug]))
          |> Molecule.Services.connection()

        case Req.request(req_opts) do
          {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
            tok = body["access_token"]

            if tok in [nil, ""] do
              raise PayPalApiError,
                status: status,
                message: "PayPal OAuth token response missing access_token"
            end

            expires_in = body["expires_in"] || 300
            :ets.insert(@token_table, {cache_key, tok, now_ms + max(0, expires_in - 60) * 1000})
            tok

          {:ok, %{status: status, body: body}} ->
            err =
              (is_map(body) && (body["error_description"] || body["error"])) ||
                Plug.Conn.Status.reason_phrase(status)

            raise PayPalApiError,
              status: status,
              message: "PayPal OAuth token request failed (#{status}): #{err}"

          {:error, reason} ->
            raise PayPalApiError,
              status: 0,
              message: "PayPal OAuth token request failed: #{inspect(reason)}"
        end
    end
  end

  defp api(opts, method, path, extra \\ []) do
    tok = get_access_token(opts)
    base = get_base_url(opts)
    body = Keyword.get(extra, :body)

    headers =
      [{"authorization", "Bearer " <> tok}, {"accept", "application/json"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: []) ++
        Keyword.get(extra, :headers, [])

    req_opts =
      [
        method: method,
        url: base <> path,
        headers: headers,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o -> if body != nil, do: Keyword.put(o, :body, Jason.encode!(body)), else: o end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: 204}} ->
        nil

      {:ok, %{status: status, body: resp}} when status in 200..299 ->
        resp

      {:ok, %{status: status, body: resp}} ->
        detail =
          (is_map(resp) && (resp["message"] || resp["error_description"])) ||
            Plug.Conn.Status.reason_phrase(status)

        m_up = method |> Atom.to_string() |> String.upcase()

        raise PayPalApiError,
          status: status,
          name: is_map(resp) && resp["name"],
          debug_id: is_map(resp) && resp["debug_id"],
          message: "PayPal #{m_up} #{path} failed (#{status}): #{detail}"

      {:error, reason} ->
        raise PayPalApiError, status: 0, message: "PayPal request failed: #{inspect(reason)}"
    end
  end

  def create_product(opts \\ [], params) do
    api(opts, :post, "/v1/catalogs/products",
      body:
        Helpers.compact(%{
          "name" => Helpers.field(params, :name),
          "description" => Helpers.field(params, :description),
          "type" => Helpers.field(params, :type) || "SERVICE",
          "category" => "SOFTWARE"
        })
    )
  end

  def create_plan(opts \\ [], params) do
    api(opts, :post, "/v1/billing/plans",
      body: %{
        "product_id" => Helpers.field(params, :productId),
        "name" => Helpers.field(params, :name),
        "billing_cycles" => [
          %{
            "frequency" => %{
              "interval_unit" => Helpers.field(params, :intervalUnit) || "MONTH",
              "interval_count" => Helpers.field(params, :intervalCount) || 1
            },
            "tenure_type" => "REGULAR",
            "sequence" => 1,
            "total_cycles" => 0,
            "pricing_scheme" => %{
              "fixed_price" => %{
                "value" => to_string(Helpers.field(params, :price)),
                "currency_code" => Helpers.field(params, :currency) || "USD"
              }
            }
          }
        ],
        "payment_preferences" => %{
          "auto_bill_outstanding" => true,
          "payment_failure_threshold" => 3
        }
      }
    )
  end

  def get_plan(opts \\ [], id),
    do: api(opts, :get, "/v1/billing/plans/#{URI.encode_www_form(id)}")

  def create_subscription(opts \\ [], params) do
    qty = Helpers.field(params, :quantity)
    idem = Helpers.field(params, :idempotencyKey)

    body =
      Helpers.compact(%{
        "plan_id" => Helpers.field(params, :planId),
        "custom_id" => Helpers.field(params, :customId),
        "quantity" => if(is_integer(qty) and qty > 1, do: Integer.to_string(qty)),
        "application_context" => %{
          "return_url" => Helpers.field(params, :returnUrl),
          "cancel_url" => Helpers.field(params, :cancelUrl),
          "user_action" => "SUBSCRIBE_NOW"
        }
      })

    hdrs = if is_binary(idem) and idem != "", do: [{"paypal-request-id", idem}], else: []
    res = api(opts, :post, "/v1/billing/subscriptions", body: body, headers: hdrs)

    approve =
      Enum.find_value(res["links"] || [], fn l -> if l["rel"] == "approve", do: l["href"] end)

    %{"id" => res["id"], "url" => approve}
  end

  def get_subscription(opts \\ [], id),
    do: api(opts, :get, "/v1/billing/subscriptions/#{URI.encode_www_form(id)}")

  def cancel_subscription(opts \\ [], id, reason \\ nil) do
    api(opts, :post, "/v1/billing/subscriptions/#{URI.encode_www_form(id)}/cancel",
      body: %{"reason" => reason || "Canceled by the subscriber"}
    )

    true
  end

  def revise_subscription(opts \\ [], id, plan_id) do
    res =
      api(opts, :post, "/v1/billing/subscriptions/#{URI.encode_www_form(id)}/revise",
        body: %{"plan_id" => plan_id}
      )

    approve =
      Enum.find_value(res["links"] || [], fn l -> if l["rel"] == "approve", do: l["href"] end)

    Helpers.compact(%{"subscription" => res, "approveUrl" => approve})
  end

  def create_order(opts \\ [], params) do
    idem = Helpers.field(params, :idempotencyKey)
    hdrs = if is_binary(idem) and idem != "", do: [{"paypal-request-id", idem}], else: []

    api(opts, :post, "/v2/checkout/orders",
      headers: hdrs,
      body: %{
        "intent" => "CAPTURE",
        "purchase_units" => [
          Helpers.compact(%{
            "reference_id" => Helpers.field(params, :referenceId),
            "custom_id" => Helpers.field(params, :customId),
            "amount" => %{
              "currency_code" => Helpers.field(params, :currency) || "USD",
              "value" => to_string(Helpers.field(params, :amount))
            }
          })
        ],
        "application_context" => %{
          "return_url" => Helpers.field(params, :returnUrl),
          "cancel_url" => Helpers.field(params, :cancelUrl),
          "user_action" => "PAY_NOW"
        }
      }
    )
  end

  def get_order(opts \\ [], id),
    do: api(opts, :get, "/v2/checkout/orders/#{URI.encode_www_form(id)}")

  def capture_order(opts \\ [], id),
    do: api(opts, :post, "/v2/checkout/orders/#{URI.encode_www_form(id)}/capture", body: %{})

  def verify_webhook_signature(opts \\ [], headers, webhook_event) do
    webhook_id = opts[:webhook_id] || System.get_env("PAYPAL_WEBHOOK_ID")

    if webhook_id in [nil, ""] do
      Helpers.config_not_configured!("PAYPAL_WEBHOOK_ID", "payment webhook verification")
    end

    res =
      api(opts, :post, "/v1/notifications/verify-webhook-signature",
        body: %{
          "auth_algo" => Helpers.header(headers, "paypal-auth-algo"),
          "cert_url" => Helpers.header(headers, "paypal-cert-url"),
          "transmission_id" => Helpers.header(headers, "paypal-transmission-id"),
          "transmission_sig" => Helpers.header(headers, "paypal-transmission-sig"),
          "transmission_time" => Helpers.header(headers, "paypal-transmission-time"),
          "webhook_id" => webhook_id,
          "webhook_event" => webhook_event
        }
      )

    is_map(res) and res["verification_status"] == "SUCCESS"
  end

  def normalize_subscription_status(status) do
    case status do
      s when s in ["APPROVAL_PENDING", "APPROVED"] -> "pending"
      "ACTIVE" -> "active"
      "SUSPENDED" -> "past_due"
      "CANCELLED" -> "canceled"
      "EXPIRED" -> "expired"
      _ -> "unknown"
    end
  end

  def map_event_type(type) do
    case type do
      t when t in ["BILLING.SUBSCRIPTION.CREATED", "BILLING.SUBSCRIPTION.ACTIVATED"] ->
        "created"

      t
      when t in [
             "BILLING.SUBSCRIPTION.UPDATED",
             "BILLING.SUBSCRIPTION.RE-ACTIVATED",
             "PAYMENT.SALE.COMPLETED"
           ] ->
        "renewed"

      "BILLING.SUBSCRIPTION.CANCELLED" ->
        "canceled"

      "BILLING.SUBSCRIPTION.SUSPENDED" ->
        "paused"

      "BILLING.SUBSCRIPTION.EXPIRED" ->
        "expired"

      t when t in ["PAYMENT.SALE.REFUNDED", "PAYMENT.SALE.REVERSED"] ->
        "refund"

      other ->
        other
    end
  end

  def normalize_subscription(sub) when is_map(sub) do
    next_billing = get_in(sub, ["billing_info", "next_billing_time"])

    period_end =
      case next_billing && DateTime.from_iso8601(next_billing) do
        {:ok, dt, _} -> DateTime.to_unix(dt, :millisecond)
        _ -> nil
      end

    status = normalize_subscription_status(sub["status"])

    Helpers.compact(%{
      "provider" => "paypal",
      "subscriptionId" => sub["id"],
      "productId" => sub["plan_id"],
      "status" => status,
      "willRenew" => status == "active",
      "currentPeriodEnd" => period_end
    })
  end

  def verify_subscription(opts \\ [], id) do
    now_ms = opts[:now_ms] || System.system_time(:millisecond)

    if String.starts_with?(id, "I-") do
      sub = get_subscription(opts, id)
      norm = normalize_subscription(sub)

      if norm["status"] == "active" and is_integer(norm["currentPeriodEnd"]) and
           norm["currentPeriodEnd"] > now_ms do
        plan =
          try do
            get_plan(opts, sub["plan_id"])
          rescue
            _ -> nil
          end

        %{
          "productId" => (is_map(plan) && plan["product_id"]) || sub["plan_id"],
          "priceId" => sub["plan_id"],
          "transactionId" => id,
          "expiresAt" =>
            DateTime.from_unix!(norm["currentPeriodEnd"], :millisecond) |> DateTime.to_iso8601(),
          "autoRenews" => true,
          "data" =>
            Helpers.compact(%{
              "customerId" => get_in(sub, ["subscriber", "payer_id"]),
              "planId" => sub["plan_id"],
              "subscriptionId" => id,
              "userId" => sub["custom_id"],
              "viaCheckoutSession" => true
            })
        }
      end
    else
      order = get_order(opts, id)
      order = if order["status"] == "APPROVED", do: capture_order(opts, id), else: order

      if order["status"] == "COMPLETED" do
        unit = List.first(order["purchase_units"] || []) || %{}
        capture = List.first(get_in(unit, ["payments", "captures"]) || []) || %{}

        %{
          "productId" => unit["reference_id"] || unit["custom_id"] || "",
          "transactionId" => capture["id"] || order["id"],
          "autoRenews" => false,
          "data" =>
            Helpers.compact(%{
              "customerId" => get_in(order, ["payer", "payer_id"]),
              "orderId" => order["id"],
              "userId" => unit["custom_id"],
              "viaCheckoutSession" => true
            })
        }
      end
    end
  end

  def handle_webhook_event(opts \\ [], req) do
    headers = Helpers.field(req, :headers) || %{}
    raw = Helpers.field(req, :body)
    event = if is_binary(raw), do: Jason.decode!(raw), else: raw

    unless verify_webhook_signature(opts, headers, event) do
      raise RuntimeError, "Invalid PayPal webhook signature."
    end

    ev_type = event["event_type"]
    mapped = map_event_type(ev_type)
    res = event["resource"] || %{}

    cond do
      String.starts_with?(ev_type || "", "BILLING.SUBSCRIPTION.") ->
        Helpers.compact(%{
          "type" => mapped,
          "transactionId" => res["id"],
          "productId" => res["plan_id"],
          "customerId" => get_in(res, ["subscriber", "payer_id"]),
          "status" => normalize_subscription_status(res["status"])
        })

      String.starts_with?(ev_type || "", "PAYMENT.SALE.") and
          is_binary(res["billing_agreement_id"]) ->
        sub = get_subscription(opts, res["billing_agreement_id"])

        Helpers.compact(%{
          "type" => mapped,
          "transactionId" => sub["id"],
          "productId" => sub["plan_id"],
          "customerId" => get_in(sub, ["subscriber", "payer_id"]),
          "status" => normalize_subscription_status(sub["status"])
        })

      true ->
        %{"type" => mapped}
    end
  end
end

defmodule Molecule.Payments.RevenueCat do
  @moduledoc "RevenueCat v1 subscriber API and webhook authentication/parsing provider."
  alias Molecule.Payments.Helpers

  @default_base_url "https://api.revenuecat.com/v1"
  @signature_header "x-revenuecat-webhook-signature"
  @default_tolerance 300

  defmodule RevenueCatApiError do
    defexception [:message, :status, :code]
  end

  def provider_name, do: "revenuecat"
  def verify_flow, do: "receipt"
  def notification_flow, do: "webhook"
  def default_base_url, do: @default_base_url
  def signature_header, do: @signature_header

  def get_base_url(opts \\ []) do
    (opts[:base_url] || System.get_env("REVENUECAT_BASE_URL") || @default_base_url)
    |> String.trim_trailing("/")
  end

  def sandbox_purchases_allowed?(opts \\ []) do
    case Keyword.fetch(opts, :allow_sandbox) do
      {:ok, v} -> v == true or v == "true"
      :error -> System.get_env("REVENUECAT_ALLOW_SANDBOX") == "true"
    end
  end

  def assert_purchase_environment_allowed!(opts \\ [], is_sandbox) do
    if is_sandbox == true and not sandbox_purchases_allowed?(opts) do
      raise RuntimeError, "Sandbox purchases are not accepted."
    end

    :ok
  end

  def get_subscriber(opts \\ [], app_user_id) do
    api_key = opts[:secret_api_key] || System.get_env("REVENUECAT_SECRET_API_KEY")

    if api_key in [nil, ""] do
      Helpers.config_not_configured!("REVENUECAT_SECRET_API_KEY", "payments")
    end

    req_opts =
      [
        method: :get,
        url: "#{get_base_url(opts)}/subscribers/#{URI.encode_www_form(app_user_id)}",
        headers: [{"authorization", "Bearer " <> api_key}, {"accept", "application/json"}],
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: %{"subscriber" => sub}}}
      when status in 200..299 and is_map(sub) ->
        sub

      {:ok, %{status: status}} when status in 200..299 ->
        raise RevenueCatApiError,
          status: status,
          message: "RevenueCat response contained no subscriber object."

      {:ok, %{status: status, body: body}} ->
        msg = (is_map(body) && body["message"]) || "RevenueCat responded with #{status}."
        raise RevenueCatApiError, status: status, code: is_map(body) && body["code"], message: msg

      {:error, reason} ->
        raise RevenueCatApiError,
          status: 0,
          message: "RevenueCat request failed: #{inspect(reason)}"
    end
  end

  defp parse_iso_ms(nil), do: nil

  defp parse_iso_ms(str) when is_binary(str) do
    case DateTime.from_iso8601(str) do
      {:ok, dt, _} -> DateTime.to_unix(dt, :millisecond)
      _ -> nil
    end
  end

  def get_effective_expiry(sub) when is_map(sub) do
    e1 = parse_iso_ms(sub["expires_date"])
    e2 = parse_iso_ms(sub["grace_period_expires_date"])

    case {e1, e2} do
      {nil, nil} -> nil
      {a, nil} -> a
      {nil, b} -> b
      {a, b} -> max(a, b)
    end
  end

  def get_store_transaction_id(sub) when is_map(sub) do
    case sub["store_transaction_id"] do
      nil -> nil
      "" -> nil
      v -> to_string(v)
    end
  end

  def find_subscription(subscriber, id) when is_map(subscriber) do
    entitlements = subscriber["entitlements"] || %{}
    subs = subscriber["subscriptions"] || %{}

    case entitlements[id] do
      %{"product_identifier" => prod_id} when is_binary(prod_id) ->
        case subs[prod_id] do
          sub when is_map(sub) -> %{productId: prod_id, entitlementId: id, subscription: sub}
          _ -> nil
        end

      _ ->
        case subs[id] do
          sub when is_map(sub) ->
            ent_id =
              Enum.find_value(entitlements, fn {k, v} ->
                if is_map(v) && v["product_identifier"] == id, do: k
              end)

            %{productId: id, entitlementId: ent_id, subscription: sub}

          _ ->
            nil
        end
    end
  end

  def get_latest_subscription(subscriber) when is_map(subscriber) do
    (subscriber["subscriptions"] || %{})
    |> Enum.map(fn {prod_id, sub} -> {prod_id, sub, get_effective_expiry(sub) || -1} end)
    |> Enum.max_by(&elem(&1, 2), fn -> nil end)
    |> case do
      nil -> nil
      {prod_id, sub, _} -> %{productId: prod_id, subscription: sub}
    end
  end

  def is_subscription_active?(sub, now_ms \\ System.system_time(:millisecond)) when is_map(sub) do
    cond do
      sub["refunded_at"] not in [nil, ""] ->
        false

      true ->
        exp = get_effective_expiry(sub)
        is_integer(exp) and exp > now_ms
    end
  end

  def will_subscription_renew?(sub) when is_map(sub) do
    sub["unsubscribe_detected_at"] in [nil, ""] and sub["refunded_at"] in [nil, ""]
  end

  def normalize_subscription_status(sub, now_ms \\ System.system_time(:millisecond))
      when is_map(sub) do
    cond do
      sub["refunded_at"] not in [nil, ""] ->
        "canceled"

      not is_subscription_active?(sub, now_ms) ->
        "expired"

      sub["auto_resume_date"] not in [nil, ""] ->
        "paused"

      sub["billing_issues_detected_at"] not in [nil, ""] ->
        "past_due"

      is_binary(sub["period_type"]) and String.downcase(sub["period_type"]) == "trial" ->
        "trialing"

      true ->
        "active"
    end
  end

  def normalize_subscription(product_id, sub, now_ms \\ System.system_time(:millisecond)) do
    Helpers.compact(%{
      "provider" => "revenuecat",
      "subscriptionId" => get_store_transaction_id(sub) || product_id,
      "productId" => product_id,
      "status" => normalize_subscription_status(sub, now_ms),
      "willRenew" => will_subscription_renew?(sub),
      "currentPeriodStart" => parse_iso_ms(sub["purchase_date"]),
      "currentPeriodEnd" => get_effective_expiry(sub)
    })
  end

  def constant_time_equals(a, b) when is_binary(a) and is_binary(b) do
    da = :crypto.mac(:hmac, :sha256, "molecule-compare", a)
    db = :crypto.mac(:hmac, :sha256, "molecule-compare", b)
    :crypto.hash_equals(da, db) and byte_size(a) == byte_size(b)
  end

  def constant_time_equals(_, _), do: false

  def verify_webhook_authorization(headers, expected) do
    actual = Helpers.header(headers, "authorization")
    is_binary(actual) and is_binary(expected) and constant_time_equals(actual, expected)
  end

  def verify_webhook_signature(header_val, raw_body, secret, opts \\ []) do
    tolerance = Keyword.get(opts, :tolerance_seconds, @default_tolerance)
    now_sec = div(opts[:now_ms] || System.system_time(:millisecond), 1000)

    with true <- is_binary(header_val) and header_val != "",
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
           end),
         true <- is_binary(parts.t) and parts.v1 != [],
         {t_int, ""} <- Integer.parse(parts.t) do
      expected =
        :crypto.mac(:hmac, :sha256, secret, "#{t_int}." <> raw_body)
        |> Base.encode16(case: :lower)

      sig_ok? = Enum.any?(parts.v1, &constant_time_equals(String.downcase(&1), expected))
      sig_ok? and abs(now_sec - t_int) <= tolerance
    else
      _ -> false
    end
  end

  def map_event_type(ev) when is_map(ev) do
    case ev["type"] do
      t when t in ["INITIAL_PURCHASE", "NON_RENEWING_PURCHASE"] ->
        "created"

      t
      when t in [
             "RENEWAL",
             "UNCANCELLATION",
             "PRODUCT_CHANGE",
             "SUBSCRIPTION_EXTENDED",
             "REFUND_REVERSED",
             "TEMPORARY_ENTITLEMENT_GRANT"
           ] ->
        "renewed"

      "CANCELLATION" ->
        if(ev["cancel_reason"] == "CUSTOMER_SUPPORT", do: "refund", else: "unsubscribed")

      "EXPIRATION" ->
        "expired"

      "SUBSCRIPTION_PAUSED" ->
        "paused"

      "BILLING_ISSUE" ->
        "billing_issue"

      "TEST" ->
        "test"

      other ->
        String.downcase(to_string(other || ""))
    end
  end

  def authenticate_webhook(opts \\ [], headers, raw_body) do
    auth_expected =
      opts[:webhook_authorization] || System.get_env("REVENUECAT_WEBHOOK_AUTHORIZATION")

    signing_secret =
      opts[:webhook_signing_secret] || System.get_env("REVENUECAT_WEBHOOK_SIGNING_SECRET")

    if auth_expected in [nil, ""] and signing_secret in [nil, ""] do
      Helpers.config_not_configured!(
        "REVENUECAT_WEBHOOK_SIGNING_SECRET",
        "RevenueCat webhook authentication"
      )
    end

    auth_ok = auth_expected in [nil, ""] or verify_webhook_authorization(headers, auth_expected)

    sig_ok =
      signing_secret in [nil, ""] or
        verify_webhook_signature(
          Helpers.header(headers, @signature_header),
          raw_body,
          signing_secret,
          opts
        )

    auth_ok and sig_ok
  end

  def parse_webhook_event(opts \\ [], headers, raw_body) do
    raw_str = if is_binary(raw_body), do: raw_body, else: Jason.encode!(raw_body)

    unless authenticate_webhook(opts, headers, raw_str) do
      raise RuntimeError, "RevenueCat webhook authentication failed."
    end

    parsed = Jason.decode!(raw_str)
    ev = parsed["event"] || parsed
    raw_type = ev["type"]
    mapped = map_event_type(ev)

    cond do
      raw_type == "TEST" ->
        %{"type" => "test"}

      raw_type in [
        "TRANSFER",
        "INVOICE_ISSUANCE",
        "SUBSCRIBER_ALIAS",
        "EXPERIMENT_ENROLLMENT",
        "VIRTUAL_CURRENCY_TRANSACTION"
      ] ->
        %{"type" => mapped}

      true ->
        if ev["environment"] == "SANDBOX", do: assert_purchase_environment_allowed!(opts, true)

        auto_renews =
          raw_type not in [
            "NON_RENEWING_PURCHASE",
            "CANCELLATION",
            "EXPIRATION",
            "SUBSCRIPTION_PAUSED",
            "BILLING_ISSUE",
            "TEMPORARY_ENTITLEMENT_GRANT"
          ]

        exp_ms = ev["expiration_at_ms"]
        now_ms = opts[:now_ms] || System.system_time(:millisecond)

        status =
          cond do
            raw_type == "CANCELLATION" and ev["cancel_reason"] == "CUSTOMER_SUPPORT" ->
              "canceled"

            raw_type == "EXPIRATION" ->
              "expired"

            raw_type == "SUBSCRIPTION_PAUSED" ->
              "paused"

            raw_type == "BILLING_ISSUE" ->
              "past_due"

            is_integer(exp_ms) and exp_ms <= now_ms ->
              "expired"

            is_binary(ev["period_type"]) and String.upcase(ev["period_type"]) == "TRIAL" ->
              "trialing"

            true ->
              "active"
          end

        expires_at =
          if is_integer(exp_ms) do
            DateTime.from_unix!(exp_ms, :millisecond)
            |> then(fn dt -> %{dt | microsecond: {elem(dt.microsecond, 0), 3}} end)
            |> DateTime.to_iso8601()
          end

        %{
          "type" => mapped,
          "subscription" =>
            Helpers.compact(%{
              "customerId" => ev["original_app_user_id"] || ev["app_user_id"],
              "productId" => ev["product_id"],
              "priceId" => List.first(ev["entitlement_ids"] || []),
              "expiresAt" => expires_at,
              "autoRenews" => auto_renews,
              "status" => status,
              "isActive" => status in ["active", "trialing"]
            })
        }
    end
  end
end

defmodule Molecule.Payments.Stripe do
  @moduledoc "Stripe v1 Checkout, Subscriptions, Billing Portal, Off-Session Charges, Connect, and Webhooks provider."
  alias Molecule.Payments.Helpers

  @default_api_base "https://api.stripe.com"

  def provider_name, do: "stripe"
  def verify_flow, do: "subscription"
  def notification_flow, do: "webhook"

  defp secret_key!(opts) do
    key = opts[:secret_key] || System.get_env("STRIPE_SECRET_KEY")
    if key in [nil, ""], do: Helpers.config_not_configured!("STRIPE_SECRET_KEY", "payments")
    key
  end

  defp webhook_secret!(opts, connect?) do
    key =
      if connect? do
        opts[:connect_webhook_secret] || System.get_env("STRIPE_CONNECT_WEBHOOK_SECRET") ||
          opts[:webhook_secret] || System.get_env("STRIPE_WEBHOOK_SECRET")
      else
        opts[:webhook_secret] || System.get_env("STRIPE_WEBHOOK_SECRET")
      end

    if key in [nil, ""],
      do: Helpers.config_not_configured!("STRIPE_WEBHOOK_SECRET", "payment webhook verification")

    key
  end

  defp api(opts, bond, operation, method, path, extra \\ []) do
    key = secret_key!(opts)
    base = String.trim_trailing(opts[:api_base_url] || @default_api_base, "/")
    idem = Keyword.get(extra, :idempotency_key)
    account = Keyword.get(extra, :stripe_account)
    form = Keyword.get(extra, :form)

    headers =
      [{"authorization", "Bearer " <> key}, {"accept", "application/json"}] ++
        if(is_binary(idem) and idem != "", do: [{"idempotency-key", idem}], else: []) ++
        if(is_binary(account) and account != "", do: [{"stripe-account", account}], else: []) ++
        if(form != nil, do: [{"content-type", "application/x-www-form-urlencoded"}], else: [])

    req_opts =
      [
        method: method,
        url: base <> path,
        headers: headers,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o ->
        if form != nil,
          do: Keyword.put(o, :body, URI.encode_query(Helpers.encode_stripe_form(form))),
          else: o
      end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: resp}} when status in 200..299 ->
        resp

      {:ok, %{status: status, body: resp}} ->
        err_obj = (is_map(resp) && resp["error"]) || %{}
        msg = err_obj["message"] || "Stripe API error (#{status})"
        track(bond, operation, err_obj["type"] || "StripeHttp#{status}")
        raise RuntimeError, msg

      {:error, reason} ->
        track(bond, operation, "StripeConnectionError")
        raise RuntimeError, "Stripe request failed: #{inspect(reason)}"
    end
  end

  defp track(bond, op, name) do
    Molecule.Analytics.track_bond_failure(%{bond: bond, operation: op, error: %{name: name}})
  end

  def normalize_subscription_status(status) do
    case status do
      "active" -> "active"
      "canceled" -> "canceled"
      "incomplete" -> "pending"
      "incomplete_expired" -> "expired"
      s when s in ["past_due", "unpaid"] -> "past_due"
      "paused" -> "paused"
      "trialing" -> "trialing"
      _ -> "unknown"
    end
  end

  def map_event_type(type) do
    case type do
      "customer.subscription.created" ->
        "created"

      t
      when t in [
             "customer.subscription.updated",
             "customer.subscription.resumed",
             "customer.subscription.pending_update_applied"
           ] ->
        "renewed"

      "customer.subscription.deleted" ->
        "canceled"

      "customer.subscription.paused" ->
        "paused"

      "customer.subscription.pending_update_expired" ->
        "expired"

      "customer.subscription.trial_will_end" ->
        "trial_ending"

      other ->
        other
    end
  end

  def normalize_subscription(sub) when is_map(sub) do
    item = List.first(get_in(sub, ["items", "data"]) || []) || %{}
    price = item["price"] || %{}
    p_start = sub["current_period_start"] || item["current_period_start"]
    p_end = sub["current_period_end"] || item["current_period_end"]
    status = normalize_subscription_status(sub["status"])

    Helpers.compact(%{
      "provider" => "stripe",
      "subscriptionId" => sub["id"],
      "customerId" =>
        if(is_map(sub["customer"]), do: sub["customer"]["id"], else: sub["customer"]),
      "productId" => price["product"] || price["id"],
      "priceId" => price["id"],
      "status" => status,
      "willRenew" => status in ["active", "trialing"] and sub["cancel_at_period_end"] != true,
      "currentPeriodStart" => if(is_integer(p_start), do: p_start * 1000),
      "currentPeriodEnd" => if(is_integer(p_end), do: p_end * 1000)
    })
  end

  def create_checkout_session(opts \\ [], params) do
    qty = max(1, floor(Helpers.field(params, :quantity) || 1))
    meta = Helpers.field(params, :metadata)

    form =
      Helpers.compact(%{
        "mode" => "subscription",
        "payment_method_types" => ["card"],
        "line_items" => [%{"price" => Helpers.field(params, :priceId), "quantity" => qty}],
        "success_url" => Helpers.field(params, :successUrl),
        "cancel_url" => Helpers.field(params, :cancelUrl),
        "customer" => Helpers.field(params, :customerId),
        "client_reference_id" => Helpers.field(params, :clientReferenceId),
        "metadata" => meta,
        "subscription_data" => if(meta, do: %{"metadata" => meta})
      })

    api(opts, "payments-stripe", "createCheckoutSession", :post, "/v1/checkout/sessions",
      form: form,
      idempotency_key: Helpers.field(params, :idempotencyKey)
    )
  end

  def create_portal_session(opts \\ [], params) do
    ret =
      Helpers.field(params, :returnUrl) ||
        System.get_env("APP_ORIGIN") ||
        System.get_env("ORIGIN")

    api(opts, "payments-stripe", "createPortalSession", :post, "/v1/billing_portal/sessions",
      form:
        Helpers.compact(%{"customer" => Helpers.field(params, :customerId), "return_url" => ret})
    )
  rescue
    e in Molecule.EmailsInbound.Helpers.Error -> reraise e, __STACKTRACE__
    _ -> nil
  end

  def get_checkout_session(opts \\ [], id) do
    api(
      opts,
      "payments-stripe",
      "getCheckoutSession",
      :get,
      "/v1/checkout/sessions/#{URI.encode_www_form(id)}"
    )
  end

  def get_subscription(opts \\ [], id) do
    sub =
      api(
        opts,
        "payments-stripe",
        "getSubscription",
        :get,
        "/v1/subscriptions/#{URI.encode_www_form(id)}?expand[]=items.data"
      )

    item = List.first(get_in(sub, ["items", "data"]) || []) || %{}

    sub
    |> Map.put_new("current_period_start", item["current_period_start"])
    |> Map.put_new("current_period_end", item["current_period_end"])
  end

  def cancel_subscription(opts \\ [], id) do
    api(
      opts,
      "payments-stripe",
      "cancelSubscription",
      :delete,
      "/v1/subscriptions/#{URI.encode_www_form(id)}"
    )
  end

  def update_subscription(opts \\ [], id, params) do
    api(
      opts,
      "payments-stripe",
      "updateSubscription",
      :post,
      "/v1/subscriptions/#{URI.encode_www_form(id)}",
      form: params
    )
  end

  def verify_webhook_signature(opts \\ [], raw_body, signature_header) do
    secret = webhook_secret!(opts, false)
    now_sec = opts[:now_seconds] || System.system_time(:second)
    tol = Keyword.get(opts, :tolerance_seconds, 300)

    unless Helpers.verify_stripe_webhook(signature_header, raw_body, secret, tol, now_sec) do
      raise RuntimeError, "Stripe webhook signature verification failed."
    end

    Jason.decode!(raw_body)
  end

  def create_setup_intent(opts \\ [], params) do
    idem = Helpers.field(params, :idempotencyKey)

    customer_id =
      case Helpers.field(params, :customerId) do
        id when is_binary(id) and id != "" ->
          id

        _ ->
          cus =
            api(opts, "payments-stripe", "createCustomer", :post, "/v1/customers",
              form:
                Helpers.compact(%{
                  "email" => Helpers.field(params, :email),
                  "metadata" => Helpers.field(params, :metadata)
                }),
              idempotency_key: if(idem, do: "#{idem}:customer")
            )

          cus["id"]
      end

    si =
      api(opts, "payments-stripe", "createSetupIntent", :post, "/v1/setup_intents",
        form:
          Helpers.compact(%{
            "customer" => customer_id,
            "payment_method_types" => ["card"],
            "usage" => "off_session",
            "metadata" => Helpers.field(params, :metadata)
          }),
        idempotency_key: idem
      )

    if si["client_secret"] in [nil, ""] do
      raise RuntimeError, "Stripe SetupIntent missing client_secret"
    end

    %{"id" => si["id"], "customerId" => customer_id, "clientSecret" => si["client_secret"]}
  end

  def retrieve_payment_method(opts \\ [], pm_id) do
    pm =
      api(
        opts,
        "payments-stripe",
        "retrievePaymentMethod",
        :get,
        "/v1/payment_methods/#{URI.encode_www_form(pm_id)}"
      )

    card = pm["card"]

    if is_map(card) do
      Helpers.compact(%{
        "id" => pm["id"],
        "customerId" => pm["customer"],
        "brand" => card["brand"],
        "last4" => card["last4"],
        "expMonth" => card["exp_month"],
        "expYear" => card["exp_year"]
      })
    end
  rescue
    _ -> nil
  end

  def detach_payment_method(opts \\ [], pm_id) do
    api(
      opts,
      "payments-stripe",
      "detachPaymentMethod",
      :post,
      "/v1/payment_methods/#{URI.encode_www_form(pm_id)}/detach",
      form: %{}
    )

    true
  rescue
    _ -> false
  end

  def report_usage_overage(opts \\ [], params) do
    meta =
      Map.merge(Helpers.field(params, :metadata) || %{}, %{
        "overagePriceId" => Helpers.field(params, :priceId)
      })

    api(opts, "payments-stripe", "reportUsageOverage", :post, "/v1/invoiceitems",
      form:
        Helpers.compact(%{
          "customer" => Helpers.field(params, :customerId),
          "amount" => round(Helpers.field(params, :amountCents)),
          "currency" => Helpers.field(params, :currency) || "usd",
          "description" => Helpers.field(params, :description),
          "subscription" => Helpers.field(params, :subscriptionId),
          "metadata" => meta
        }),
      idempotency_key: Helpers.field(params, :idempotencyKey)
    )
  end

  def charge_off_session(opts \\ [], params) do
    amt = Helpers.field(params, :amountCents)
    rounded = if is_number(amt), do: round(amt), else: 0

    if rounded <= 0 do
      raise ArgumentError, "chargeOffSession requires a positive amountCents"
    end

    cid = Helpers.field(params, :customerId)

    pm_id =
      Helpers.field(params, :paymentMethodId) ||
        (
          cus =
            api(
              opts,
              "payments-stripe",
              "retrieveCustomer",
              :get,
              "/v1/customers/#{URI.encode_www_form(cid)}"
            )

          default_pm = get_in(cus, ["invoice_settings", "default_payment_method"])

          if is_binary(default_pm) and default_pm != "" do
            default_pm
          else
            list =
              api(
                opts,
                "payments-stripe",
                "listPaymentMethods",
                :get,
                "/v1/payment_methods?customer=#{URI.encode_www_form(cid)}&type=card&limit=1"
              )

            get_in(list, ["data", Access.at(0), "id"])
          end
        )

    if pm_id in [nil, ""] do
      %{
        "id" => nil,
        "status" => "failed",
        "amountCents" => 0,
        "failureMessage" => "No saved card on file for this customer."
      }
    else
      pi =
        api(opts, "payments-stripe", "chargeOffSession", :post, "/v1/payment_intents",
          form:
            Helpers.compact(%{
              "amount" => rounded,
              "currency" => Helpers.field(params, :currency) || "usd",
              "customer" => cid,
              "payment_method" => pm_id,
              "off_session" => true,
              "confirm" => true,
              "automatic_payment_methods" => %{"enabled" => true, "allow_redirects" => "never"},
              "description" => Helpers.field(params, :description),
              "metadata" => Helpers.field(params, :metadata)
            }),
          idempotency_key: Helpers.field(params, :idempotencyKey)
        )

      status =
        case pi["status"] do
          "succeeded" -> "succeeded"
          "requires_action" -> "requires_action"
          _ -> "failed"
        end

      Helpers.compact(%{
        "id" => pi["id"],
        "status" => status,
        "amountCents" => pi["amount"] || rounded,
        "declineCode" => get_in(pi, ["last_payment_error", "decline_code"]),
        "failureMessage" => get_in(pi, ["last_payment_error", "message"])
      })
    end
  end

  def create_connected_account(opts \\ [], params) do
    api(opts, "payments-stripe-connect", "createConnectedAccount", :post, "/v1/accounts",
      form:
        Helpers.compact(%{
          "type" => Helpers.field(params, :type) || "express",
          "country" => Helpers.field(params, :country),
          "email" => Helpers.field(params, :email),
          "metadata" => Helpers.field(params, :metadata)
        })
    )
  end

  def create_account_link(opts \\ [], params) do
    api(opts, "payments-stripe-connect", "createAccountLink", :post, "/v1/account_links",
      form: %{
        "account" => Helpers.field(params, :accountId),
        "refresh_url" => Helpers.field(params, :refreshUrl),
        "return_url" => Helpers.field(params, :returnUrl),
        "type" => Helpers.field(params, :type) || "account_onboarding"
      }
    )
  end

  def create_transfer(opts \\ [], params) do
    api(opts, "payments-stripe-connect", "createTransfer", :post, "/v1/transfers",
      form:
        Helpers.compact(%{
          "amount" => Helpers.field(params, :amount),
          "currency" => Helpers.field(params, :currency) || "usd",
          "destination" =>
            Helpers.field(params, :destinationAccountId) || Helpers.field(params, :destination),
          "metadata" => Helpers.field(params, :metadata)
        })
    )
  end

  def create_payout(opts \\ [], params) do
    api(opts, "payments-stripe-connect", "createPayout", :post, "/v1/payouts",
      stripe_account: Helpers.field(params, :accountId),
      form:
        Helpers.compact(%{
          "amount" => Helpers.field(params, :amount),
          "currency" => Helpers.field(params, :currency) || "usd"
        })
    )
  end

  def get_account_status(opts \\ [], id) do
    acc =
      api(
        opts,
        "payments-stripe-connect",
        "getAccountStatus",
        :get,
        "/v1/accounts/#{URI.encode_www_form(id)}"
      )

    due = get_in(acc, ["requirements", "currently_due"]) || []

    %{
      "id" => acc["id"],
      "chargesEnabled" => acc["charges_enabled"] == true,
      "payoutsEnabled" => acc["payouts_enabled"] == true,
      "requirementsCurrent" => due == [],
      "type" => acc["type"],
      "currentlyDue" => due
    }
  end

  def process_connect_webhook(opts \\ [], headers, raw_body) do
    sig = Helpers.header(headers, "stripe-signature")

    if sig in [nil, ""] do
      raise RuntimeError, "Missing stripe-signature header"
    end

    secret = webhook_secret!(opts, true)
    now_sec = opts[:now_seconds] || System.system_time(:second)
    tol = Keyword.get(opts, :tolerance_seconds, 300)

    unless Helpers.verify_stripe_webhook(sig, raw_body, secret, tol, now_sec) do
      raise RuntimeError, "Stripe Connect webhook signature verification failed."
    end

    ev = Jason.decode!(raw_body)

    mapped =
      case ev["type"] do
        t
        when t in [
               "account.updated",
               "payout.created",
               "transfer.created",
               "application_fee.refunded"
             ] ->
          t

        _ ->
          "unknown"
      end

    account_id =
      Helpers.header(headers, "stripe-account") || ev["account"] ||
        get_in(ev, ["data", "object", "id"])

    Helpers.compact(%{
      "type" => mapped,
      "accountId" => account_id,
      "data" => get_in(ev, ["data", "object"]),
      "raw" => ev
    })
  end

  def verify_subscription(opts \\ [], id) do
    now_ms = opts[:now_ms] || System.system_time(:millisecond)

    {sub, via_cs?} =
      if String.starts_with?(id, "cs_") do
        cs = get_checkout_session(opts, id)
        sub_id = cs["subscription"]
        {if(is_binary(sub_id), do: get_subscription(opts, sub_id)), true}
      else
        {get_subscription(opts, id), false}
      end

    if is_map(sub) do
      norm = normalize_subscription(sub)

      if norm["status"] in ["active", "trialing"] and is_integer(norm["currentPeriodEnd"]) and
           norm["currentPeriodEnd"] > now_ms do
        %{
          "productId" => norm["productId"],
          "priceId" => norm["priceId"],
          "transactionId" => norm["subscriptionId"],
          "expiresAt" =>
            DateTime.from_unix!(norm["currentPeriodEnd"], :millisecond) |> DateTime.to_iso8601(),
          "autoRenews" => norm["willRenew"],
          "data" => %{"customerId" => norm["customerId"], "viaCheckoutSession" => via_cs?}
        }
      end
    end
  end
end
