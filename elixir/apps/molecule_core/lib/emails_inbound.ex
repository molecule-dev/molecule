defmodule Molecule.EmailsInbound.Helpers do
  @moduledoc false

  defmodule Error do
    defexception [
      :message,
      :status_code,
      :error_key,
      :code,
      :error_name,
      :fix,
      :retry_after_seconds
    ]
  end

  def config_not_configured!(key, category, custom_message \\ nil) do
    def_entry = Molecule.Secrets.definition(key)
    info = Molecule.Secrets.not_configured(key, category, def_entry)

    raise Error,
      message: custom_message || info["message"],
      status_code: info["statusCode"] || 503,
      error_key: info["errorKey"] || "config.notConfigured"
  end

  def field(map, key) when is_map(map) do
    cond do
      Map.has_key?(map, key) ->
        Map.get(map, key)

      is_atom(key) and Map.has_key?(map, Atom.to_string(key)) ->
        Map.get(map, Atom.to_string(key))

      is_binary(key) ->
        Enum.find_value(map, fn
          {k, v} when is_atom(k) -> if Atom.to_string(k) == key, do: v
          _ -> nil
        end)

      true ->
        nil
    end
  end

  def field(_, _), do: nil

  def header(headers, name) when is_map(headers) do
    target = String.downcase(name)

    Enum.find_value(headers, fn {k, v} ->
      if String.downcase(to_string(k)) == target do
        case v do
          [first | _] -> to_string(first)
          nil -> nil
          other -> to_string(other)
        end
      end
    end)
  end

  def header(_, _), do: nil

  def safe_equal?(a, b)
      when is_binary(a) and is_binary(b) and byte_size(a) == byte_size(b) and byte_size(a) > 0 do
    :crypto.hash_equals(a, b)
  end

  def safe_equal?(_, _), do: false

  def unwrap_message_id(nil), do: nil

  def unwrap_message_id(val) when is_binary(val) do
    trimmed = String.trim(val)

    cond do
      trimmed == "" ->
        nil

      String.starts_with?(trimmed, "<") and String.ends_with?(trimmed, ">") ->
        inner = trimmed |> binary_part(1, byte_size(trimmed) - 2) |> String.trim()
        if inner == "", do: nil, else: inner

      true ->
        trimmed
    end
  end

  def unwrap_message_id(_), do: nil

  def split_address_list(nil), do: []
  def split_address_list(""), do: []

  def split_address_list(list) when is_list(list) do
    list |> Enum.flat_map(&split_address_list/1)
  end

  def split_address_list(str) when is_binary(str) do
    {parts, cur, _q, _d, _esc} =
      str
      |> String.graphemes()
      |> Enum.reduce({[], [], false, 0, false}, fn ch, {acc, cur, in_q, angle_d, esc} ->
        cond do
          esc ->
            {acc, [ch | cur], in_q, angle_d, false}

          ch == "\\" and in_q ->
            {acc, [ch | cur], in_q, angle_d, true}

          ch == "\"" ->
            {acc, [ch | cur], not in_q, angle_d, false}

          not in_q and ch == "<" ->
            {acc, [ch | cur], in_q, angle_d + 1, false}

          not in_q and ch == ">" and angle_d > 0 ->
            {acc, [ch | cur], in_q, angle_d - 1, false}

          not in_q and angle_d == 0 and ch == "," ->
            item = cur |> Enum.reverse() |> IO.iodata_to_binary() |> String.trim()
            {[item | acc], [], false, 0, false}

          true ->
            {acc, [ch | cur], in_q, angle_d, false}
        end
      end)

    last = cur |> Enum.reverse() |> IO.iodata_to_binary() |> String.trim()

    [last | parts]
    |> Enum.reverse()
    |> Enum.reject(&(&1 == ""))
  end

  def split_address_list(_), do: []

  def compact(map) when is_map(map) do
    Map.reject(map, fn {_, v} -> is_nil(v) end)
  end

  def parse_iso_timestamp(nil), do: nil

  def parse_iso_timestamp(val) when is_binary(val) do
    case DateTime.from_iso8601(val) do
      {:ok, dt, _} -> DateTime.to_iso8601(dt)
      _ -> nil
    end
  end

  def parse_iso_timestamp(val) when is_integer(val) do
    DateTime.from_unix!(val, :second) |> DateTime.to_iso8601()
  end

  def parse_iso_timestamp(_), do: nil

  def parse_form_body(body) when is_map(body) do
    Map.new(body, fn {k, v} -> {to_string(k), v} end)
  end

  def parse_form_body(body) when is_binary(body) do
    URI.query_decoder(body) |> Enum.into(%{})
  end

  def parse_form_body(_), do: %{}

  def reply_via_email_bond(email, reply) do
    to_list = field(email, :to) || []
    from_addr = field(reply, :from) || List.first(to_list)

    if from_addr in [nil, ""] do
      raise Error,
        message:
          "Cannot dispatch inbound reply: no `from` address was supplied and the original email has no recipient to fall back to."
    end

    orig_subject = field(email, :subject) || ""

    subject =
      case field(reply, :subject) do
        s when is_binary(s) and s != "" ->
          s

        _ ->
          if Regex.match?(~r/^re:/i, orig_subject),
            do: orig_subject,
            else: "Re: " <> orig_subject
      end

    msg_id = field(email, :messageId)
    orig_refs = field(email, :references) || []

    base_headers =
      if is_binary(msg_id) and msg_id != "" do
        refs =
          (Enum.map(orig_refs, &"<#{&1}>") ++ ["<#{msg_id}>"])
          |> Enum.uniq()
          |> Enum.join(" ")

        %{"In-Reply-To" => "<#{msg_id}>", "References" => refs}
      else
        %{}
      end

    merged_headers = Map.merge(base_headers, field(reply, :headers) || %{})

    attachments =
      case field(reply, :attachments) do
        list when is_list(list) ->
          Enum.map(list, fn a ->
            b64 = field(a, :contentBase64) || ""
            bytes = Base.decode64!(b64)

            compact(%{
              filename: field(a, :name),
              contentType: field(a, :contentType),
              content: bytes,
              cid: field(a, :contentId)
            })
          end)

        _ ->
          nil
      end

    mail_msg =
      compact(%{
        from: from_addr,
        to: field(email, :from),
        subject: subject,
        text: field(reply, :textBody),
        html: field(reply, :htmlBody),
        headers: if(map_size(merged_headers) > 0, do: merged_headers),
        attachments: attachments
      })

    res = Molecule.Email.send_mail(mail_msg)
    %{"id" => field(res, :messageId) || ""}
  end

  def parse_raw_mime(raw, overrides \\ %{}) when is_binary(raw) do
    raw = String.replace(raw, "\r\n", "\n")

    {head_block, body_block} =
      case String.split(raw, "\n\n", parts: 2) do
        [h, b] -> {h, b}
        [h] -> {h, ""}
      end

    headers = parse_mime_headers(head_block)
    ct = header_string(headers["content-type"]) || "text/plain"
    {text_body, html_body, attachments} = parse_mime_body(ct, headers, body_block)

    from_list = split_address_list(header_string(headers["from"]))
    to_list = split_address_list(header_string(headers["to"]))
    cc_list = split_address_list(header_string(headers["cc"]))
    msg_id = unwrap_message_id(header_string(headers["message-id"]))
    in_reply_to = unwrap_message_id(header_string(headers["in-reply-to"]))

    refs =
      case header_string(headers["references"]) do
        nil ->
          nil

        s ->
          list =
            s
            |> String.split(~r/\s+/, trim: true)
            |> Enum.map(&unwrap_message_id/1)
            |> Enum.reject(&is_nil/1)

          if list == [], do: nil, else: list
      end

    base =
      compact(%{
        "id" => overrides["id"] || msg_id || "",
        "messageId" => msg_id || overrides["messageId"],
        "from" => List.first(from_list) || "",
        "to" => to_list,
        "cc" => if(cc_list != [], do: cc_list),
        "subject" => header_string(headers["subject"]) || "",
        "headers" => headers,
        "receivedAt" => overrides["receivedAt"] || DateTime.utc_now() |> DateTime.to_iso8601(),
        "textBody" => text_body,
        "htmlBody" => html_body,
        "inReplyTo" => in_reply_to,
        "references" => refs,
        "attachments" => if(attachments != [], do: attachments)
      })

    base
  end

  defp header_string(nil), do: nil
  defp header_string([first | _]), do: first
  defp header_string(s) when is_binary(s), do: s

  defp parse_mime_headers(head_block) do
    unfolded = Regex.replace(~r/\n[ \t]+/, head_block, " ")

    unfolded
    |> String.split("\n", trim: true)
    |> Enum.reduce(%{}, fn line, acc ->
      case String.split(line, ":", parts: 2) do
        [k, v] ->
          key = k |> String.trim() |> String.downcase()
          val = String.trim(v)

          Map.update(acc, key, val, fn
            list when is_list(list) -> list ++ [val]
            prev -> [prev, val]
          end)

        _ ->
          acc
      end
    end)
  end

  defp parse_mime_body(ct, headers, body) do
    ct_lower = String.downcase(ct)

    if String.starts_with?(ct_lower, "multipart/") do
      case Regex.run(~r/boundary=(?:"([^"]+)"|([^;\s]+))/i, ct) do
        [_, b1] -> parse_multipart(b1, body)
        [_, "", b2] -> parse_multipart(b2, body)
        [_, b1, _] -> parse_multipart(b1, body)
        _ -> {decode_transfer(headers, body), nil, []}
      end
    else
      decoded = decode_transfer(headers, body)
      disp = String.downcase(header_string(headers["content-disposition"]) || "")

      cond do
        String.contains?(disp, "attachment") ->
          name =
            extract_param(headers["content-disposition"], "filename") || extract_param(ct, "name") ||
              "attachment"

          mime = ct |> String.split(";") |> List.first() |> String.trim() |> String.downcase()
          cid = unwrap_message_id(header_string(headers["content-id"]))

          att =
            compact(%{
              "name" => name,
              "contentType" => mime,
              "contentBase64" => Base.encode64(decoded),
              "sizeBytes" => byte_size(decoded),
              "contentId" => cid
            })

          {nil, nil, [att]}

        String.starts_with?(ct_lower, "text/html") ->
          {nil, decoded, []}

        true ->
          {decoded, nil, []}
      end
    end
  end

  defp parse_multipart(boundary, body) do
    delim = "--" <> boundary

    body
    |> String.split(delim)
    |> Enum.drop(1)
    |> Enum.reject(&(String.starts_with?(&1, "--") or String.trim(&1) == ""))
    |> Enum.reduce({nil, nil, []}, fn raw_part, {t_acc, h_acc, a_acc} ->
      part = raw_part |> String.trim_leading("\n") |> String.trim_trailing("\n")

      {ph, pb} =
        case String.split(part, "\n\n", parts: 2) do
          [h, b] -> {h, b}
          [h] -> {h, ""}
        end

      p_headers = parse_mime_headers(ph)
      p_ct = header_string(p_headers["content-type"]) || "text/plain"
      {t, h, a} = parse_mime_body(p_ct, p_headers, pb)
      {t_acc || t, h_acc || h, a_acc ++ a}
    end)
  end

  defp decode_transfer(headers, body) do
    enc = String.downcase(header_string(headers["content-transfer-encoding"]) || "")

    case enc do
      "base64" ->
        cleaned = Regex.replace(~r/\s+/, body, "")

        case Base.decode64(cleaned) do
          {:ok, bytes} -> bytes
          :error -> body
        end

      "quoted-printable" ->
        body
        |> String.replace("=\n", "")
        |> then(
          &Regex.replace(~r/=([0-9A-Fa-f]{2})/, &1, fn _, hex ->
            <<String.to_integer(hex, 16)>>
          end)
        )

      _ ->
        body
    end
  end

  defp extract_param(nil, _key), do: nil

  defp extract_param(val, key) do
    str = header_string(val) || ""

    case Regex.run(~r/#{key}=(?:"([^"]+)"|([^;\s]+))/i, str) do
      [_, v1] when v1 != "" -> v1
      [_, "", v2] -> v2
      [_, v1, _] -> v1
      _ -> nil
    end
  end
end

defmodule Molecule.EmailsInbound.AgentMail do
  @moduledoc "AgentMail inbound email webhook verification, hydration, attachment download, and reply."
  @behaviour Molecule.EmailsInbound
  alias Molecule.EmailsInbound.Helpers
  alias Molecule.EmailsInbound.Helpers.Error

  @default_base_url "https://api.agentmail.to"
  @default_replay_window 300
  @inbox_memo_table :molecule_agentmail_inbox_memo
  @inbox_memo_limit 1000

  def default_base_url, do: @default_base_url
  def default_replay_window_seconds, do: @default_replay_window
  def webhook_secret_prefix, do: "whsec_"
  def signature_version, do: "v1"

  def message_path(inbox_id, message_id) do
    "/v0/inboxes/#{URI.encode_www_form(inbox_id)}/messages/#{URI.encode_www_form(message_id)}"
  end

  def get_base_url(opts \\ []) do
    (opts[:base_url] || System.get_env("AGENTMAIL_BASE_URL") || @default_base_url)
    |> String.trim_trailing("/")
  end

  def get_api_key(opts \\ []) do
    key = opts[:api_key] || System.get_env("AGENTMAIL_API_KEY")
    if key in [nil, ""], do: Helpers.config_not_configured!("AGENTMAIL_API_KEY", "inbound email")
    key
  end

  def reset_inbox_memo do
    if :ets.whereis(@inbox_memo_table) != :undefined do
      :ets.delete_all_objects(@inbox_memo_table)
    end

    :ok
  end

  defp ensure_memo_table do
    if :ets.whereis(@inbox_memo_table) == :undefined do
      try do
        :ets.new(@inbox_memo_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  defp remember_inbox(email_id, inbox_id) do
    ensure_memo_table()
    seq = System.unique_integer([:monotonic, :positive])
    :ets.insert(@inbox_memo_table, {email_id, inbox_id, seq})

    if :ets.info(@inbox_memo_table, :size) > @inbox_memo_limit do
      @inbox_memo_table
      |> :ets.tab2list()
      |> Enum.sort_by(&elem(&1, 2))
      |> Enum.take(:ets.info(@inbox_memo_table, :size) - @inbox_memo_limit)
      |> Enum.each(fn {k, _, _} -> :ets.delete(@inbox_memo_table, k) end)
    end
  end

  defp lookup_inbox(email_id) do
    ensure_memo_table()

    case :ets.lookup(@inbox_memo_table, email_id) do
      [{^email_id, inbox_id, _}] -> inbox_id
      _ -> nil
    end
  end

  @impl true
  def supports_reply(_opts), do: true

  @impl true
  def verify_signature(opts, headers, body) do
    secret = opts[:webhook_secret] || System.get_env("AGENTMAIL_WEBHOOK_SECRET")

    if secret in [nil, ""] do
      Helpers.config_not_configured!("AGENTMAIL_WEBHOOK_SECRET", "inbound email")
    end

    id = Helpers.header(headers, "svix-id") || Helpers.header(headers, "webhook-id")
    ts = Helpers.header(headers, "svix-timestamp") || Helpers.header(headers, "webhook-timestamp")

    sig_header =
      Helpers.header(headers, "svix-signature") || Helpers.header(headers, "webhook-signature")

    replay_window =
      opts[:replay_window_seconds] ||
        case Integer.parse(System.get_env("AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS") || "") do
          {n, ""} when n >= 0 -> n
          _ -> @default_replay_window
        end

    now_sec = opts[:now_seconds] || System.system_time(:second)

    with true <-
           is_binary(id) and id != "" and is_binary(ts) and is_binary(sig_header) and
             sig_header != "",
         true <- Regex.match?(~r/^\d+$/, ts),
         {ts_int, ""} <- Integer.parse(ts),
         true <- abs(now_sec - ts_int) <= replay_window,
         raw_key = String.replace_prefix(secret, "whsec_", ""),
         {:ok, key_bytes} when byte_size(key_bytes) > 0 <- Base.decode64(raw_key) do
      body_bytes = if is_binary(body), do: body, else: IO.iodata_to_binary(body)
      expected = :crypto.mac(:hmac, :sha256, key_bytes, "#{id}.#{ts}." <> body_bytes)

      sig_header
      |> String.split(~r/\s+/, trim: true)
      |> Enum.any?(fn entry ->
        case String.split(entry, ",", parts: 2) do
          ["v1", b64] when b64 != "" ->
            case Base.decode64(b64) do
              {:ok, decoded} -> Helpers.safe_equal?(decoded, expected)
              :error -> false
            end

          _ ->
            false
        end
      end)
    else
      _ -> false
    end
  end

  def agent_mail_request(opts, method, path, body \\ nil) do
    api_key = get_api_key(opts)
    url = get_base_url(opts) <> path
    headers = [{"authorization", "Bearer " <> api_key}, {"accept", "application/json"}]

    req_opts =
      [
        method: method,
        url: url,
        headers: headers,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o -> if body != nil, do: Keyword.put(o, :json, body), else: o end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: resp_body}} when status in 200..299 ->
        resp_body

      {:ok, %{status: status, body: resp_body, headers: resp_headers}} ->
        code = if is_map(resp_body), do: resp_body["code"] || resp_body["name"]

        detail =
          if is_map(resp_body),
            do: resp_body["message"] || resp_body["error"] || "HTTP #{status}",
            else: to_string(resp_body)

        fix = if is_map(resp_body), do: resp_body["fix"]

        retry_after =
          case resp_headers["retry-after"] do
            [v | _] ->
              case Integer.parse(v) do
                {n, ""} -> n
                _ -> nil
              end

            _ ->
              nil
          end

        code_part = if code, do: " (#{code})", else: ""
        fix_part = if fix, do: " #{fix}", else: ""
        method_up = method |> Atom.to_string() |> String.upcase()

        raise Error,
          message:
            "AgentMail #{method_up} #{path} failed with HTTP #{status}#{code_part}: #{detail}#{fix_part}",
          status_code: status,
          code: code,
          error_name: if(is_map(resp_body), do: resp_body["name"]),
          fix: fix,
          retry_after_seconds: retry_after

      {:error, reason} ->
        raise Error, message: "AgentMail request failed: #{inspect(reason)}"
    end
  end

  def get_message(opts, inbox_id, message_id) do
    agent_mail_request(opts, :get, message_path(inbox_id, message_id))
  end

  def get_attachment_download(opts, inbox_id, message_id, attachment_id) do
    path =
      "#{message_path(inbox_id, message_id)}/attachments/#{URI.encode_www_form(attachment_id)}"

    agent_mail_request(opts, :get, path)
  end

  def download_attachment(opts, inbox_id, message_id, attachment_id) do
    meta = get_attachment_download(opts, inbox_id, message_id, attachment_id)
    dl_url = is_map(meta) && meta["download_url"]

    if dl_url in [nil, ""] do
      raise Error,
        message:
          "AgentMail returned no download_url for attachment #{attachment_id} of message #{message_id}."
    end

    req_opts =
      [
        method: :get,
        url: dl_url,
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:attachment_timeout_ms] || 60_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: bytes}} when status in 200..299 ->
        raw = if is_binary(bytes), do: bytes, else: Jason.encode!(bytes)
        %{bytes: raw, meta: meta}

      {:ok, %{status: status}} ->
        raise Error,
          message:
            "AgentMail attachment download for #{attachment_id} failed with HTTP #{status}.",
          status_code: status

      {:error, reason} ->
        raise Error, message: "AgentMail attachment download failed: #{inspect(reason)}"
    end
  end

  @impl true
  def parse_webhook_payload(opts, _headers, body) do
    payload =
      cond do
        is_map(body) ->
          body

        is_binary(body) ->
          case Jason.decode(body) do
            {:ok, decoded} -> decoded
            {:error, _} -> raise Error, message: "AgentMail webhook body is not valid JSON."
          end

        true ->
          raise Error, message: "AgentMail webhook payload is not a JSON object."
      end

    unless is_map(payload) do
      raise Error, message: "AgentMail webhook payload is not a JSON object."
    end

    event_type = payload["event_type"]

    unless is_binary(event_type) and event_type != "" do
      raise Error, message: "AgentMail webhook payload has no `event_type`."
    end

    unless String.starts_with?(event_type, "message.received") do
      raise Error,
        message:
          ~s|AgentMail event "#{event_type}" is not an inbound message — register this webhook URL for `message.received` (and, if wanted, its .spam/.blocked/.unauthenticated variants) only.|
    end

    msg = payload["message"]

    unless is_map(msg) and is_binary(msg["inbox_id"]) and msg["inbox_id"] != "" and
             is_binary(msg["message_id"]) and msg["message_id"] != "" do
      raise Error,
        message:
          "AgentMail webhook payload has no `message` with string `inbox_id` and `message_id`."
    end

    inbox_id = msg["inbox_id"]
    message_id = msg["message_id"]
    configured_inbox = opts[:inbox_id] || System.get_env("AGENTMAIL_INBOX_ID")

    if is_binary(configured_inbox) and configured_inbox != "" and inbox_id != configured_inbox do
      raise Error,
        message:
          ~s|AgentMail webhook is for inbox "#{inbox_id}", not the configured AGENTMAIL_INBOX_ID — scope the webhook to this inbox (inbox_ids on the webhook) or unset AGENTMAIL_INBOX_ID.|
    end

    hydrated =
      if not is_binary(msg["text"]) and not is_binary(msg["html"]) do
        full = get_message(opts, inbox_id, message_id)

        Map.merge(msg, if(is_map(full), do: full, else: %{}))
        |> Map.put("inbox_id", inbox_id)
        |> Map.put("message_id", message_id)
      else
        msg
      end

    attachments =
      case hydrated["attachments"] do
        list when is_list(list) and list != [] ->
          Enum.map(list, fn att ->
            att_id = att["attachment_id"]
            %{bytes: bytes} = download_attachment(opts, inbox_id, message_id, att_id)

            Helpers.compact(%{
              "name" => att["filename"] || att_id,
              "contentType" => att["content_type"] || "application/octet-stream",
              "contentBase64" => Base.encode64(bytes),
              "sizeBytes" => att["size"] || byte_size(bytes),
              "contentId" => Helpers.unwrap_message_id(att["content_id"])
            })
          end)

        _ ->
          nil
      end

    headers =
      case hydrated["headers"] do
        h when is_map(h) -> Map.new(h, fn {k, v} -> {String.downcase(to_string(k)), v} end)
        _ -> %{}
      end

    from_list = Helpers.split_address_list(hydrated["from"] || hydrated["from_"])
    to_list = Helpers.split_address_list(hydrated["to"])
    cc_list = Helpers.split_address_list(hydrated["cc"])

    refs =
      case hydrated["references"] do
        list when is_list(list) ->
          cleaned = list |> Enum.map(&Helpers.unwrap_message_id/1) |> Enum.reject(&is_nil/1)
          if cleaned == [], do: nil, else: cleaned

        s when is_binary(s) ->
          cleaned =
            s
            |> String.split(~r/\s+/, trim: true)
            |> Enum.map(&Helpers.unwrap_message_id/1)
            |> Enum.reject(&is_nil/1)

          if cleaned == [], do: nil, else: cleaned

        _ ->
          nil
      end

    received_at =
      Helpers.parse_iso_timestamp(hydrated["timestamp"]) ||
        Helpers.parse_iso_timestamp(hydrated["created_at"]) ||
        DateTime.utc_now() |> DateTime.to_iso8601()

    remember_inbox(message_id, inbox_id)

    Helpers.compact(%{
      "id" => message_id,
      "messageId" => Helpers.unwrap_message_id(message_id),
      "from" => List.first(from_list) || "",
      "to" => to_list,
      "cc" => if(cc_list != [], do: cc_list),
      "subject" => hydrated["subject"] || "",
      "headers" => headers,
      "receivedAt" => received_at,
      "textBody" => if(is_binary(hydrated["text"]), do: hydrated["text"]),
      "htmlBody" => if(is_binary(hydrated["html"]), do: hydrated["html"]),
      "inReplyTo" => Helpers.unwrap_message_id(hydrated["in_reply_to"]),
      "references" => refs,
      "attachments" => attachments
    })
  end

  @impl true
  def reply_to(opts, email, reply) do
    email_id = Helpers.field(email, :id)
    inbox_id = opts[:inbox_id] || System.get_env("AGENTMAIL_INBOX_ID") || lookup_inbox(email_id)

    if inbox_id in [nil, ""] do
      raise Error,
        message:
          "Cannot reply to AgentMail message #{email_id}: its inbox is unknown in this process. Set AGENTMAIL_INBOX_ID to the inbox_id that receives mail (required for replies sent from a later request or after a restart)."
    end

    attachments =
      case Helpers.field(reply, :attachments) do
        list when is_list(list) and list != [] ->
          Enum.map(list, fn a ->
            cid = Helpers.field(a, :contentId)

            Helpers.compact(%{
              "filename" => Helpers.field(a, :name),
              "content_type" => Helpers.field(a, :contentType),
              "content" => Helpers.field(a, :contentBase64),
              "content_id" => cid,
              "content_disposition" => if(cid not in [nil, ""], do: "inline")
            })
          end)

        _ ->
          nil
      end

    payload =
      Helpers.compact(%{
        "to" => Helpers.field(email, :from),
        "text" => Helpers.field(reply, :textBody),
        "html" => Helpers.field(reply, :htmlBody),
        "headers" => Helpers.field(reply, :headers),
        "attachments" => attachments
      })

    res = agent_mail_request(opts, :post, "#{message_path(inbox_id, email_id)}/reply", payload)
    %{"id" => (is_map(res) && res["message_id"]) || ""}
  end
end

defmodule Molecule.EmailsInbound.Mailgun do
  @moduledoc "Mailgun inbound email webhook verification, MIME/form parsing, and reply."
  @behaviour Molecule.EmailsInbound
  alias Molecule.EmailsInbound.Helpers

  @default_replay_window 300

  @impl true
  def supports_reply(_opts), do: true

  @impl true
  def verify_signature(opts, _headers, body) do
    key =
      opts[:webhook_signing_key] ||
        opts[:api_key] ||
        System.get_env("MAILGUN_WEBHOOK_SIGNING_KEY") ||
        System.get_env("MAILGUN_API_KEY")

    if key in [nil, ""] do
      Helpers.config_not_configured!("MAILGUN_API_KEY", "inbound email")
    end

    fields = Helpers.parse_form_body(body)
    ts = fields["timestamp"]
    token = fields["token"]
    sig = fields["signature"]

    replay_window =
      opts[:replay_window_seconds] ||
        case Integer.parse(System.get_env("MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS") || "") do
          {n, ""} when n >= 0 -> n
          _ -> @default_replay_window
        end

    now_sec = opts[:now_seconds] || System.system_time(:second)

    with true <-
           is_binary(ts) and ts != "" and is_binary(token) and token != "" and is_binary(sig) and
             sig != "",
         {ts_int, _} <- Integer.parse(ts),
         true <- abs(now_sec - ts_int) <= replay_window do
      expected =
        :crypto.mac(:hmac, :sha256, key, ts <> token)
        |> Base.encode16(case: :lower)

      Helpers.safe_equal?(String.downcase(sig), expected)
    else
      _ -> false
    end
  end

  @impl true
  def parse_webhook_payload(_opts, _headers, body) do
    fields = Helpers.parse_form_body(body)

    headers =
      case fields["message-headers"] do
        s when is_binary(s) ->
          case Jason.decode(s) do
            {:ok, pairs} when is_list(pairs) ->
              Enum.reduce(pairs, %{}, fn
                [k, v], acc ->
                  lk = String.downcase(to_string(k))
                  sv = to_string(v)

                  Map.update(acc, lk, sv, fn
                    list when is_list(list) -> list ++ [sv]
                    prev -> [prev, sv]
                  end)

                _, acc ->
                  acc
              end)

            _ ->
              %{}
          end

        _ ->
          %{}
      end

    from = fields["From"] || fields["from"] || fields["sender"] || ""
    to_list = Helpers.split_address_list(fields["To"] || fields["to"] || fields["recipient"])
    cc_list = Helpers.split_address_list(fields["Cc"] || fields["cc"])
    subject = fields["Subject"] || fields["subject"] || ""

    msg_id =
      Helpers.unwrap_message_id(
        fields["Message-Id"] || fields["message-id"] || headers["message-id"]
      )

    date_hdr =
      case headers["date"] do
        [first | _] -> first
        s when is_binary(s) -> s
        _ -> ""
      end

    id =
      msg_id ||
        "mailgun-" <>
          (:crypto.hash(:sha256, "#{from}\0#{date_hdr}\0#{subject}")
           |> Base.encode16(case: :lower)
           |> binary_part(0, 32))

    received_at =
      case Integer.parse(to_string(fields["timestamp"] || "")) do
        {ts, _} ->
          ts
          |> DateTime.from_unix!(:second)
          |> then(fn dt -> %{dt | microsecond: {0, 3}} end)
          |> DateTime.to_iso8601()

        :error ->
          DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()
      end

    in_reply_to = Helpers.unwrap_message_id(fields["In-Reply-To"] || headers["in-reply-to"])

    refs_raw = fields["References"] || headers["references"]

    refs =
      case refs_raw do
        s when is_binary(s) ->
          list =
            s
            |> String.split(~r/\s+/, trim: true)
            |> Enum.map(&Helpers.unwrap_message_id/1)
            |> Enum.reject(&is_nil/1)

          if list == [], do: nil, else: list

        _ ->
          nil
      end

    attachments =
      case Integer.parse(to_string(fields["attachment-count"] || "0")) do
        {count, _} when count > 0 ->
          1..count
          |> Enum.flat_map(fn i ->
            case fields["attachment-#{i}"] do
              s when is_binary(s) ->
                case Jason.decode(s) do
                  {:ok, m} when is_map(m) ->
                    [
                      Helpers.compact(%{
                        "name" => m["name"] || "attachment-#{i}",
                        "contentType" => m["content-type"] || "application/octet-stream",
                        "contentBase64" => m["content"] || "",
                        "sizeBytes" => m["size"],
                        "contentId" => Helpers.unwrap_message_id(m["content-id"])
                      })
                    ]

                  _ ->
                    []
                end

              _ ->
                []
            end
          end)
          |> then(fn l -> if l == [], do: nil, else: l end)

        _ ->
          nil
      end

    Helpers.compact(%{
      "id" => id,
      "messageId" => msg_id,
      "from" => from,
      "to" => to_list,
      "cc" => if(cc_list != [], do: cc_list),
      "subject" => subject,
      "headers" => headers,
      "receivedAt" => received_at,
      "textBody" => fields["body-plain"],
      "htmlBody" => fields["body-html"],
      "inReplyTo" => in_reply_to,
      "references" => refs,
      "attachments" => attachments
    })
  end

  @impl true
  def reply_to(_opts, email, reply), do: Helpers.reply_via_email_bond(email, reply)
end

defmodule Molecule.EmailsInbound.SES do
  @moduledoc "AWS SES inbound email (via SNS) webhook verification, MIME parsing, and reply."
  @behaviour Molecule.EmailsInbound
  alias Molecule.EmailsInbound.Helpers
  alias Molecule.EmailsInbound.Helpers.Error

  @cert_cache_table :molecule_ses_cert_cache

  def reset_signing_cert_cache do
    if :ets.whereis(@cert_cache_table) != :undefined do
      :ets.delete_all_objects(@cert_cache_table)
    end

    :ok
  end

  defp ensure_cert_cache do
    if :ets.whereis(@cert_cache_table) == :undefined do
      try do
        :ets.new(@cert_cache_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  def allowed_signing_cert_url?(url) when is_binary(url) do
    uri = URI.parse(url)

    uri.scheme == "https" and
      is_binary(uri.host) and
      Regex.match?(~r/^sns\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com(?:\.cn)?$/, uri.host) and
      is_binary(uri.path) and
      String.ends_with?(String.downcase(uri.path), ".pem")
  end

  def allowed_signing_cert_url?(_), do: false

  def build_sns_canonical_string(payload) when is_map(payload) do
    keys =
      if payload["Type"] in ["SubscriptionConfirmation", "UnsubscribeConfirmation"] do
        ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"]
      else
        ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"]
      end

    keys
    |> Enum.flat_map(fn k ->
      case payload[k] do
        v when is_binary(v) -> [k, v]
        _ -> []
      end
    end)
    |> Enum.join("\n")
    |> Kernel.<>("\n")
  end

  defp topic_arn_account_id(arn) when is_binary(arn) do
    case String.split(arn, ":") do
      [_, _, _, _, account | _] ->
        if Regex.match?(~r/^\d{12}$/, account), do: account

      _ ->
        nil
    end
  end

  defp topic_arn_account_id(_), do: nil

  defp fetch_cert(opts, url) do
    ensure_cert_cache()

    case :ets.lookup(@cert_cache_table, url) do
      [{^url, pem}] ->
        {:ok, pem}

      _ ->
        req_opts =
          [
            method: :get,
            url: url,
            retry: false,
            redirect: false,
            decode_body: false,
            receive_timeout: opts[:cert_timeout_ms] || 5_000
          ]
          |> Keyword.merge(Keyword.take(opts, [:plug]))
          |> Molecule.Services.connection()

        case Req.request(req_opts) do
          {:ok, %{status: status, body: pem}} when status in 200..299 and is_binary(pem) ->
            if String.contains?(pem, "BEGIN CERTIFICATE") do
              :ets.insert(@cert_cache_table, {url, pem})
              {:ok, pem}
            else
              :error
            end

          _ ->
            :error
        end
    end
  end

  @impl true
  def supports_reply(_opts), do: true

  @impl true
  def verify_signature(opts, _headers, body) do
    expected_topic = opts[:topic_arn] || System.get_env("AWS_SES_INBOUND_TOPIC_ARN")
    expected_account = opts[:account_id] || System.get_env("AWS_SES_INBOUND_ACCOUNT_ID")

    if expected_topic in [nil, ""] and expected_account in [nil, ""] do
      Helpers.config_not_configured!(
        "AWS_SES_INBOUND_TOPIC_ARN",
        "inbound email",
        "Neither AWS_SES_INBOUND_TOPIC_ARN nor AWS_SES_INBOUND_ACCOUNT_ID is set — SES inbound webhook verification is fail-closed without an origin pin. Set AWS_SES_INBOUND_TOPIC_ARN to the exact topic ARN your SES receipt rule publishes to, or AWS_SES_INBOUND_ACCOUNT_ID to your 12-digit AWS account id, in api/.env."
      )
    end

    do_verify_ses_signature(opts, expected_topic, expected_account, body)
  end

  defp do_verify_ses_signature(opts, expected_topic, expected_account, body) do
    parsed =
      cond do
        is_map(body) -> {:ok, body}
        is_binary(body) -> Jason.decode(body)
        true -> :error
      end

    required = [
      "Type",
      "MessageId",
      "Message",
      "Timestamp",
      "Signature",
      "SigningCertURL",
      "SignatureVersion"
    ]

    with {:ok, payload} when is_map(payload) <- parsed,
         true <- Enum.all?(required, &(is_binary(payload[&1]) and payload[&1] != "")),
         topic = payload["TopicArn"],
         true <-
           (is_binary(expected_topic) and expected_topic != "" and topic == expected_topic) or
             (is_binary(expected_account) and expected_account != "" and
                topic_arn_account_id(topic) == expected_account),
         true <- allowed_signing_cert_url?(payload["SigningCertURL"]),
         digest when digest != nil <-
           (case payload["SignatureVersion"] do
              "2" -> :sha256
              "1" -> :sha
              _ -> nil
            end),
         {:ok, pem} <- fetch_cert(opts, payload["SigningCertURL"]),
         {:ok, sig_bytes} <- Base.decode64(payload["Signature"]),
         [{:Certificate, der, :not_encrypted} | _] <- :public_key.pem_decode(pem),
         cert <- :public_key.pkix_decode_cert(der, :otp),
         {:OTPCertificate,
          {:OTPTBSCertificate, _, _, _, _, _, _, _, {:OTPSubjectPublicKeyInfo, _, pub_key}, _, _,
           _}, _, _} <- cert do
      canonical = build_sns_canonical_string(payload)
      :public_key.verify(canonical, digest, sig_bytes, pub_key)
    else
      _ -> false
    end
  rescue
    _ -> false
  end

  @impl true
  def parse_webhook_payload(_opts, _headers, body) do
    parsed =
      cond do
        is_map(body) ->
          body

        is_binary(body) ->
          case Jason.decode(body) do
            {:ok, d} -> d
            {:error, _} -> raise Error, message: "SES inbound webhook body is not valid JSON."
          end

        true ->
          raise Error, message: "SES inbound webhook body is not an SNS notification payload."
      end

    unless is_map(parsed) and is_binary(parsed["Type"]) and is_binary(parsed["MessageId"]) do
      raise Error, message: "SES inbound webhook body is not an SNS notification payload."
    end

    if parsed["Type"] in ["SubscriptionConfirmation", "UnsubscribeConfirmation"] do
      hdrs =
        if is_binary(parsed["SubscribeURL"]) and parsed["SubscribeURL"] != "",
          do: %{"x-sns-subscribe-url" => parsed["SubscribeURL"]},
          else: %{}

      %{
        "id" => parsed["MessageId"],
        "from" => "",
        "to" => [],
        "subject" => "__sns:" <> parsed["Type"],
        "headers" => hdrs,
        "receivedAt" =>
          Helpers.parse_iso_timestamp(parsed["Timestamp"]) ||
            DateTime.utc_now() |> DateTime.to_iso8601()
      }
    else
      ses_msg =
        case Jason.decode(parsed["Message"] || "") do
          {:ok, m} when is_map(m) -> m
          _ -> raise Error, message: "SES inbound notification `Message` is not valid JSON."
        end

      mail = ses_msg["mail"]

      unless is_map(mail) do
        raise Error, message: "SES inbound notification is missing the `mail` field."
      end

      ses_id = mail["messageId"] || parsed["MessageId"]

      ts =
        Helpers.parse_iso_timestamp(mail["timestamp"]) ||
          DateTime.utc_now() |> DateTime.to_iso8601()

      if is_binary(ses_msg["content"]) and ses_msg["content"] != "" do
        raw_mime = Base.decode64!(ses_msg["content"])

        Helpers.parse_raw_mime(raw_mime, %{
          "id" => ses_id,
          "messageId" => ses_id,
          "receivedAt" => ts
        })
      else
        ch = mail["commonHeaders"] || %{}

        hdrs =
          Enum.reduce(mail["headers"] || [], %{}, fn
            %{"name" => k, "value" => v}, acc ->
              lk = String.downcase(to_string(k))
              sv = to_string(v)

              Map.update(acc, lk, sv, fn
                list when is_list(list) -> list ++ [sv]
                prev -> [prev, sv]
              end)

            _, acc ->
              acc
          end)

        hdrs =
          hdrs
          |> then(fn h ->
            if is_binary(ch["messageId"]) and not Map.has_key?(h, "message-id"),
              do: Map.put(h, "message-id", ch["messageId"]),
              else: h
          end)
          |> then(fn h ->
            if is_binary(ch["subject"]) and not Map.has_key?(h, "subject"),
              do: Map.put(h, "subject", ch["subject"]),
              else: h
          end)

        from = List.first(ch["from"] || []) || mail["source"] || ""
        to_list = ch["to"] || mail["destination"] || []
        cc_list = ch["cc"] || []
        msg_id = Helpers.unwrap_message_id(ch["messageId"]) || ses_id
        in_reply_to = Helpers.unwrap_message_id(ch["inReplyTo"])

        refs =
          case hdrs["references"] do
            s when is_binary(s) ->
              list =
                s
                |> String.split(~r/\s+/, trim: true)
                |> Enum.map(&Helpers.unwrap_message_id/1)
                |> Enum.reject(&is_nil/1)

              if list == [], do: nil, else: list

            _ ->
              nil
          end

        Helpers.compact(%{
          "id" => ses_id,
          "messageId" => msg_id,
          "from" => from,
          "to" => to_list,
          "cc" => if(cc_list != [], do: cc_list),
          "subject" => ch["subject"] || "",
          "headers" => hdrs,
          "receivedAt" => ts,
          "inReplyTo" => in_reply_to,
          "references" => refs
        })
      end
    end
  end

  @impl true
  def reply_to(_opts, email, reply), do: Helpers.reply_via_email_bond(email, reply)
end

defmodule Molecule.Email.SES do
  @moduledoc "AWS SESv2 outbound email transport signed with AWS SigV4."
  @behaviour Molecule.Email
  alias Molecule.Email.HTTP
  alias Molecule.Email.HTTP.Error

  @impl true
  def deliver(opts, message), do: send_mail(opts, message)

  def send_mail(opts, message) do
    access_key = opts[:access_key_id] || System.get_env("AWS_ACCESS_KEY_ID")
    secret_key = opts[:secret_access_key] || System.get_env("AWS_SECRET_ACCESS_KEY")

    if access_key in [nil, ""] or secret_key in [nil, ""] do
      err = %Error{
        message: "AWS SES credentials are required for email delivery.",
        status_code: 503,
        error_key: "config.notConfigured"
      }

      Molecule.Analytics.track_bond_failure(%{
        bond: "emails-ses",
        operation: "send",
        error: %{name: "CredentialsProviderError"}
      })

      {:error, err}
    else
      do_send(opts, message, access_key, secret_key)
    end
  end

  defp do_send(opts, message, access_key, secret_key) do
    region = opts[:region] || System.get_env("AWS_SES_REGION") || "us-east-1"

    endpoint =
      (opts[:endpoint] || System.get_env("AWS_SES_ENDPOINT") ||
         "https://email.#{region}.amazonaws.com")
      |> String.trim_trailing("/")

    to_list = normalize_addrs(message[:to] || message["to"])
    cc_list = normalize_addrs(message[:cc] || message["cc"])
    bcc_list = normalize_addrs(message[:bcc] || message["bcc"])
    from = format_addr(message[:from] || message["from"] || "")
    subject = HTTP.line(to_string(message[:subject] || message["subject"] || ""), "subjects")
    raw_mime = build_raw_mime(from, to_list, cc_list, subject, message)

    sig =
      [
        access_key_id: access_key,
        secret_access_key: secret_key,
        region: region,
        service: :ses
      ]
      |> then(fn s ->
        tok = opts[:session_token] || System.get_env("AWS_SESSION_TOKEN")
        if tok not in [nil, ""], do: Keyword.put(s, :token, tok), else: s
      end)

    req_opts =
      [
        method: :post,
        url: endpoint <> "/v2/email/outbound-emails",
        json: %{
          "Content" => %{"Raw" => %{"Data" => Base.encode64(raw_mime)}}
        },
        aws_sigv4: sig,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 ->
        msg_id = is_map(body) && (body["MessageId"] || body["messageId"])

        if msg_id in [nil, ""] do
          err = %Error{message: "AWS SES email response did not contain a message ID."}

          Molecule.Analytics.track_bond_failure(%{
            bond: "emails-ses",
            operation: "send",
            error: %{name: "SesError"}
          })

          {:error, err}
        else
          accepted = Enum.map(to_list ++ cc_list ++ bcc_list, &raw_email/1)

          {:ok,
           %{
             accepted: accepted,
             rejected: [],
             messageId: msg_id,
             response: msg_id
           }}
        end

      {:ok, %{status: status}} when status in 300..599 ->
        err = %Error{status: status, message: "AWS SES email request returned HTTP #{status}."}

        Molecule.Analytics.track_bond_failure(%{
          bond: "emails-ses",
          operation: "send",
          error: %{name: "SesHttp#{status}"}
        })

        {:error, err}

      {:error, _} ->
        err = %Error{message: "AWS SES email request failed."}

        Molecule.Analytics.track_bond_failure(%{
          bond: "emails-ses",
          operation: "send",
          error: %{name: "SesError"}
        })

        {:error, err}
    end
  rescue
    e in Error ->
      Molecule.Analytics.track_bond_failure(%{
        bond: "emails-ses",
        operation: "send",
        error: %{name: "SesError"}
      })

      {:error, e}
  end

  defp normalize_addrs(nil), do: []
  defp normalize_addrs(list) when is_list(list), do: list
  defp normalize_addrs(single), do: [single]

  defp format_addr(%{name: name, address: addr}) when is_binary(name) and name != "",
    do: ~s|"#{HTTP.line(name)}" <#{HTTP.line(addr)}>|

  defp format_addr(%{"name" => name, "address" => addr}) when is_binary(name) and name != "",
    do: ~s|"#{HTTP.line(name)}" <#{HTTP.line(addr)}>|

  defp format_addr(%{address: addr}), do: HTTP.line(addr)
  defp format_addr(%{"address" => addr}), do: HTTP.line(addr)
  defp format_addr(addr) when is_binary(addr), do: HTTP.line(addr)

  defp raw_email(%{address: addr}), do: addr
  defp raw_email(%{"address" => addr}), do: addr
  defp raw_email(addr) when is_binary(addr), do: addr

  defp build_raw_mime(from, to_list, cc_list, subject, message) do
    text = message[:text] || message["text"]
    html = message[:html] || message["html"]
    extra_headers = message[:headers] || message["headers"] || %{}

    header_lines =
      [
        "From: #{from}",
        if(to_list != [], do: "To: " <> Enum.map_join(to_list, ", ", &format_addr/1)),
        if(cc_list != [], do: "Cc: " <> Enum.map_join(cc_list, ", ", &format_addr/1)),
        "Subject: #{subject}",
        "MIME-Version: 1.0"
      ]
      |> Enum.reject(&is_nil/1)
      |> Kernel.++(
        Enum.map(extra_headers, fn {k, v} -> "#{k}: #{HTTP.line(to_string(v), "headers")}" end)
      )

    if is_binary(text) and is_binary(html) do
      b = "mol_ses_boundary"

      Enum.join(
        header_lines ++ [~s|Content-Type: multipart/alternative; boundary="#{b}"|],
        "\r\n"
      ) <>
        "\r\n\r\n--#{b}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n#{text}\r\n--#{b}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n#{html}\r\n--#{b}--\r\n"
    else
      {ct, body} =
        if is_binary(html),
          do: {"text/html; charset=utf-8", html},
          else: {"text/plain; charset=utf-8", text || ""}

      Enum.join(header_lines ++ ["Content-Type: #{ct}"], "\r\n") <> "\r\n\r\n" <> body
    end
  end
end
