defmodule Molecule.Channel.Helpers do
  @moduledoc false

  def header(headers, name) when is_map(headers) do
    target = String.downcase(name)

    Enum.find_value(headers, fn {k, v} ->
      if String.downcase(to_string(k)) == target do
        case v do
          [first | _] -> to_string(first)
          bin when is_binary(bin) -> bin
          _ -> nil
        end
      end
    end)
  end

  def header(_, _), do: nil

  def field(map, key) when is_map(map) do
    case Map.fetch(map, key) do
      {:ok, v} -> v
      :error -> Map.get(map, Atom.to_string(key))
    end
  end

  def field(_, _), do: nil

  def compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  def request_json(opts, provider, url, body, headers) do
    req_opts =
      [
        method: :post,
        url: url,
        body: Jason.encode!(body),
        headers: [{"content-type", "application/json"} | headers],
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:timeout_ms] || 10_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: raw}} when status in 200..299 ->
        case Jason.decode(raw) do
          {:ok, map} when is_map(map) ->
            map

          {:ok, _} ->
            raise ArgumentError, "#{provider} channel returned an invalid response."

          {:error, _} ->
            raise RuntimeError, "#{provider} channel returned invalid JSON."
        end

      {:ok, %{status: status}} ->
        raise RuntimeError, "#{provider} channel request returned HTTP #{status}."

      {:error, err} ->
        type =
          if is_struct(err), do: err.__struct__ |> Module.split() |> List.last(), else: "Error"

        raise RuntimeError, "#{provider} channel request failed (#{type})."
    end
  end

  def iso_now, do: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()

  def iso_from_unix_sec(sec) when is_number(sec) do
    DateTime.from_unix!(trunc(sec * 1000), :millisecond) |> DateTime.to_iso8601()
  end

  def iso_from_unix_ms(ms) when is_number(ms) do
    DateTime.from_unix!(trunc(ms), :millisecond) |> DateTime.to_iso8601()
  end

  def hmac_sha256_hex(secret, data) do
    :crypto.mac(:hmac, :sha256, secret, data) |> Base.encode16(case: :lower)
  end

  def safe_equal?(a, b) when is_binary(a) and is_binary(b) do
    byte_size(a) == byte_size(b) and :crypto.hash_equals(a, b)
  end

  def safe_equal?(_, _), do: false
end

defmodule Molecule.Channel.Discord do
  @behaviour Molecule.Channel
  alias Molecule.Channel.Helpers

  @default_base "https://discord.com/api/v10"
  @features %{
    "text" => true,
    "buttons" => true,
    "attachments" => true,
    "threads" => true,
    "signedWebhooks" => true
  }

  def name(_opts \\ []), do: "discord"
  @impl true
  def list_supported_features(_opts \\ []), do: @features

  @impl true
  def send_message(opts, to, msg) do
    if to in [nil, ""], do: raise(ArgumentError, "Discord channel ID is required.")
    token = opts[:bot_token] || System.get_env("CHANNEL_DISCORD_BOT_TOKEN")

    if token in [nil, ""] do
      raise RuntimeError,
            "Discord bot token not configured. Set CHANNEL_DISCORD_BOT_TOKEN or provide a REST client."
    end

    base = String.trim_trailing(opts[:api_base_url] || @default_base, "/")
    url = "#{base}/channels/#{URI.encode_www_form(to)}/messages"

    body = %{}
    text = Helpers.field(msg, :text)
    body = if text not in [nil, ""], do: Map.put(body, "content", text), else: body

    buttons = Helpers.field(msg, :buttons) || []

    body =
      if buttons != [] do
        comps =
          Enum.map(buttons, fn b ->
            %{
              "type" => 2,
              "style" => 1,
              "label" => Helpers.field(b, :label),
              "custom_id" => Helpers.field(b, :value)
            }
          end)

        Map.put(body, "components", [%{"type" => 1, "components" => comps}])
      else
        body
      end

    attachments = Helpers.field(msg, :attachments) || []

    embeds =
      for att <- attachments, url_val = Helpers.field(att, :url), url_val not in [nil, ""] do
        ct = Helpers.field(att, :contentType)
        cap = Helpers.field(att, :caption)

        Helpers.compact(%{
          "url" => url_val,
          "description" => if(cap not in [nil, ""], do: cap),
          "image" =>
            if(is_binary(ct) and String.starts_with?(ct, "image/"), do: %{"url" => url_val})
        })
      end

    body = if embeds != [], do: Map.put(body, "embeds", embeds), else: body
    thread_id = Helpers.field(msg, :thread_id)
    body = if thread_id not in [nil, ""], do: Map.put(body, "thread_id", thread_id), else: body

    res = Helpers.request_json(opts, "Discord", url, body, [{"authorization", "Bot #{token}"}])

    delivered =
      case res["timestamp"] do
        ts when is_binary(ts) and ts != "" ->
          case DateTime.from_iso8601(ts) do
            {:ok, dt, _} -> DateTime.to_iso8601(dt)
            _ -> Helpers.iso_now()
          end

        _ ->
          Helpers.iso_now()
      end

    %{"messageId" => res["id"] || "", "deliveredAt" => delivered}
  end

  @impl true
  def verify_webhook_signature(opts, headers, body) do
    sig_hex = (Helpers.header(headers, "x-signature-ed25519") || "") |> String.trim()
    ts = Helpers.header(headers, "x-signature-timestamp")

    pub_hex =
      (opts[:public_key] || System.get_env("CHANNEL_DISCORD_PUBLIC_KEY") || "") |> String.trim()

    with true <- is_binary(ts) and byte_size(ts) > 0,
         true <- Regex.match?(~r/^[0-9a-fA-F]{128}$/, sig_hex),
         true <- Regex.match?(~r/^[0-9a-fA-F]{64}$/, pub_hex),
         {:ok, sig} <- Base.decode16(sig_hex, case: :mixed),
         {:ok, pub} <- Base.decode16(pub_hex, case: :mixed) do
      raw = if is_binary(body), do: body, else: to_string(body)
      :crypto.verify(:eddsa, :none, ts <> raw, sig, [pub, :ed25519])
    else
      _ -> false
    end
  rescue
    _ -> false
  end

  @impl true
  def parse_inbound(_opts, payload) when not is_map(payload),
    do: raise(ArgumentError, "Discord inbound payload must be an object.")

  def parse_inbound(_opts, payload) do
    channel_id = get_in(payload, ["channel", "id"]) || payload["channel_id"] || ""

    user_id =
      get_in(payload, ["member", "user", "id"]) ||
        get_in(payload, ["user", "id"]) ||
        get_in(payload, ["author", "id"]) || ""

    text =
      case payload["type"] do
        2 ->
          case get_in(payload, ["data", "name"]) do
            n when is_binary(n) and n != "" -> "/" <> n
            _ -> nil
          end

        3 ->
          get_in(payload, ["data", "custom_id"])

        _ ->
          if is_binary(payload["content"]), do: payload["content"], else: nil
      end

    atts =
      case get_in(payload, ["message", "attachments"]) do
        list when is_list(list) and list != [] ->
          Enum.map(list, fn a ->
            Helpers.compact(%{
              "filename" => a["filename"],
              "contentType" => a["content_type"],
              "url" => a["url"]
            })
          end)

        _ ->
          nil
      end

    Helpers.compact(%{
      "from" => user_id,
      "channel" => "discord",
      "text" => text,
      "attachments" => atts,
      "thread_id" => if(channel_id != "", do: channel_id),
      "payload" => payload,
      "receivedAt" => Helpers.iso_now()
    })
  end
end

defmodule Molecule.Channel.Messenger do
  @behaviour Molecule.Channel
  alias Molecule.Channel.Helpers

  @default_base "https://graph.facebook.com"
  @default_version "v22.0"
  @features %{
    "text" => true,
    "buttons" => true,
    "attachments" => true,
    "threads" => false,
    "signedWebhooks" => true
  }

  def name(_opts \\ []), do: "messenger"
  @impl true
  def list_supported_features(_opts \\ []), do: @features

  @impl true
  def send_message(opts, to, msg) do
    if to in [nil, ""], do: raise(ArgumentError, "Messenger recipient (PSID) is required.")
    token = opts[:page_access_token] || System.get_env("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN")

    if token in [nil, ""],
      do: raise(RuntimeError, "Messenger page access token is not configured.")

    base = String.trim_trailing(opts[:api_base_url] || @default_base, "/")
    ver = opts[:api_version] || @default_version
    url = "#{base}/#{ver}/me/messages?access_token=#{URI.encode_www_form(token)}"

    kind = Helpers.field(msg, :kind)
    text = Helpers.field(msg, :text)
    buttons = Helpers.field(msg, :buttons) || []
    attachments = Helpers.field(msg, :attachments) || []

    message_part =
      cond do
        kind == "media" and attachments != [] ->
          first = hd(attachments)
          att_url = Helpers.field(first, :url)

          %{
            "attachment" => %{
              "type" => pick_attachment_type(first),
              "payload" =>
                if(att_url not in [nil, ""],
                  do: %{"url" => att_url, "is_reusable" => false},
                  else: %{}
                )
            }
          }

        kind == "rich" and buttons != [] and length(buttons) <= 3 ->
          %{
            "attachment" => %{
              "type" => "template",
              "payload" => %{
                "template_type" => "button",
                "text" => text || "",
                "buttons" =>
                  Enum.map(buttons, fn b ->
                    %{
                      "type" => "postback",
                      "title" => Helpers.field(b, :label),
                      "payload" => Helpers.field(b, :value)
                    }
                  end)
              }
            }
          }

        kind == "rich" and buttons != [] ->
          Helpers.compact(%{
            "text" => text,
            "quick_replies" =>
              Enum.map(buttons, fn b ->
                %{
                  "content_type" => "text",
                  "title" => Helpers.field(b, :label),
                  "payload" => Helpers.field(b, :value)
                }
              end)
          })

        true ->
          Helpers.compact(%{"text" => text})
      end

    body = %{
      "recipient" => %{"id" => to},
      "messaging_type" => opts[:default_messaging_type] || "RESPONSE",
      "message" => message_part
    }

    res = Helpers.request_json(opts, "Messenger", url, body, [])
    if res["error"], do: raise(RuntimeError, "Messenger rejected the message.")
    %{"messageId" => res["message_id"] || "", "deliveredAt" => Helpers.iso_now()}
  end

  defp pick_attachment_type(att) do
    ct = String.downcase(Helpers.field(att, :contentType) || "")
    name = String.downcase(Helpers.field(att, :filename) || "")

    cond do
      String.starts_with?(ct, "image/") -> "image"
      String.starts_with?(ct, "video/") -> "video"
      String.starts_with?(ct, "audio/") -> "audio"
      Regex.match?(~r/\.(png|jpg|jpeg|gif|webp|bmp)$/, name) -> "image"
      Regex.match?(~r/\.(mp4|mov|webm|avi|mkv)$/, name) -> "video"
      Regex.match?(~r/\.(mp3|wav|ogg|m4a|aac|flac)$/, name) -> "audio"
      true -> "file"
    end
  end

  @impl true
  def verify_webhook_signature(opts, headers, body) do
    secret = opts[:app_secret] || System.get_env("CHANNEL_MESSENGER_APP_SECRET")
    sig_header = (Helpers.header(headers, "x-hub-signature-256") || "") |> String.trim()

    with true <- is_binary(secret) and byte_size(secret) > 0,
         [_, hex] <- Regex.run(~r/^sha256=([0-9a-fA-F]+)$/, sig_header) do
      expected = Helpers.hmac_sha256_hex(secret, body)
      Helpers.safe_equal?(String.downcase(hex), expected)
    else
      _ -> false
    end
  end

  @impl true
  def parse_inbound(_opts, payload) when not is_map(payload),
    do: raise(ArgumentError, "Messenger inbound payload is not an object.")

  def parse_inbound(_opts, payload) do
    messaging =
      case payload["entry"] do
        [%{"messaging" => [first | _]} | _] when is_map(first) -> first
        _ -> raise ArgumentError, "Messenger inbound payload has no messaging entries."
      end

    from = get_in(messaging, ["sender", "id"]) || ""

    received_at =
      case messaging["timestamp"] do
        ts when is_number(ts) and ts != 0 -> Helpers.iso_from_unix_ms(ts)
        _ -> Helpers.iso_now()
      end

    cond do
      is_map(messaging["message"]) ->
        m = messaging["message"]
        text = get_in(m, ["quick_reply", "payload"]) || m["text"]

        atts =
          case m["attachments"] do
            list when is_list(list) and list != [] ->
              Enum.map(list, fn a ->
                ct =
                  case a["type"] do
                    "image" -> "image/*"
                    "video" -> "video/*"
                    "audio" -> "audio/*"
                    "file" -> "application/octet-stream"
                    _ -> nil
                  end

                Helpers.compact(%{"url" => get_in(a, ["payload", "url"]), "contentType" => ct})
              end)

            _ ->
              nil
          end

        Helpers.compact(%{
          "from" => from,
          "channel" => "messenger",
          "text" => text,
          "attachments" => atts,
          "payload" => payload,
          "receivedAt" => received_at
        })

      is_map(messaging["postback"]) ->
        pb = messaging["postback"]

        Helpers.compact(%{
          "from" => from,
          "channel" => "messenger",
          "text" => pb["payload"] || pb["title"],
          "payload" => payload,
          "receivedAt" => received_at
        })

      messaging["delivery"] || messaging["read"] ->
        %{
          "from" => from,
          "channel" => "messenger",
          "payload" => payload,
          "receivedAt" => received_at
        }

      true ->
        raise ArgumentError,
              "Messenger inbound payload did not match a supported messaging variant."
    end
  end
end

defmodule Molecule.Channel.Slack do
  @behaviour Molecule.Channel
  alias Molecule.Channel.Helpers

  @default_base "https://slack.com/api"
  @features %{
    "text" => true,
    "buttons" => true,
    "attachments" => true,
    "threads" => true,
    "signedWebhooks" => true
  }

  def name(_opts \\ []), do: "slack"
  @impl true
  def list_supported_features(_opts \\ []), do: @features

  @impl true
  def send_message(opts, to, msg) do
    token = opts[:bot_token] || System.get_env("SLACK_BOT_TOKEN")

    if token in [nil, ""] do
      raise RuntimeError,
            "Slack channel provider requires a bot token. Set config.botToken or SLACK_BOT_TOKEN."
    end

    text = Helpers.field(msg, :text)
    thread_id = Helpers.field(msg, :thread_id)
    kind = Helpers.field(msg, :kind)
    buttons = Helpers.field(msg, :buttons) || []
    attachments = Helpers.field(msg, :attachments) || []

    body =
      Helpers.compact(%{
        "channel" => to,
        "text" => text,
        "thread_ts" => if(thread_id not in [nil, ""], do: thread_id)
      })

    body =
      if kind == "rich" and buttons != [] do
        section =
          if text not in [nil, ""],
            do: [%{"type" => "section", "text" => %{"type" => "mrkdwn", "text" => text}}],
            else: []

        elements =
          buttons
          |> Enum.with_index()
          |> Enum.map(fn {b, i} ->
            %{
              "type" => "button",
              "text" => %{"type" => "plain_text", "text" => Helpers.field(b, :label)},
              "value" => Helpers.field(b, :value),
              "action_id" => "mol_action_#{i}"
            }
          end)

        Map.put(body, "blocks", section ++ [%{"type" => "actions", "elements" => elements}])
      else
        body
      end

    body =
      if attachments != [] do
        mapped =
          Enum.map(attachments, fn a ->
            url_val = Helpers.field(a, :url)
            ct = Helpers.field(a, :contentType)
            cap = Helpers.field(a, :caption)
            is_img = is_binary(ct) and String.starts_with?(ct, "image/")

            Helpers.compact(%{
              "title" => Helpers.field(a, :filename),
              "text" => cap,
              "fallback" => cap,
              "image_url" => if(url_val && is_img, do: url_val),
              "title_link" => if(url_val && not is_img, do: url_val)
            })
          end)

        Map.put(body, "attachments", mapped)
      else
        body
      end

    base = String.trim_trailing(opts[:api_base_url] || @default_base, "/")

    res =
      Helpers.request_json(opts, "Slack", "#{base}/chat.postMessage", body, [
        {"authorization", "Bearer #{token}"}
      ])

    unless res["ok"] == true do
      raise RuntimeError, "Slack rejected chat.postMessage."
    end

    ts = res["ts"]

    unless is_binary(ts) and ts != "" do
      raise RuntimeError, "Slack chat.postMessage response missing ts"
    end

    delivered =
      case Float.parse(ts) do
        {n, _} -> Helpers.iso_from_unix_sec(n)
        _ -> Helpers.iso_now()
      end

    %{"messageId" => ts, "deliveredAt" => delivered}
  end

  @impl true
  def verify_webhook_signature(opts, headers, body) do
    secret = opts[:signing_secret] || System.get_env("SLACK_SIGNING_SECRET")
    sig = Helpers.header(headers, "x-slack-signature")
    ts = Helpers.header(headers, "x-slack-request-timestamp")
    tolerance = opts[:signature_tolerance_seconds] || 300
    now = opts[:now_sec] || System.system_time(:second)

    with true <- is_binary(secret) and byte_size(secret) > 0,
         true <- is_binary(sig) and is_binary(ts),
         true <- Regex.match?(~r/^\d{1,20}$/, ts),
         parsed_ts = String.to_integer(ts),
         true <- abs(now - parsed_ts) <= tolerance do
      expected = "v0=" <> Helpers.hmac_sha256_hex(secret, "v0:#{ts}:#{body}")
      Helpers.safe_equal?(sig, expected)
    else
      _ -> false
    end
  end

  @impl true
  def parse_inbound(_opts, payload) when is_binary(payload) do
    fields = URI.decode_query(payload)
    parse_slash(fields, payload)
  end

  def parse_inbound(_opts, payload) when not is_map(payload),
    do: raise(ArgumentError, "Slack parseInbound: payload is not an object")

  def parse_inbound(_opts, %{"command" => cmd, "user_id" => uid} = payload)
      when is_binary(cmd) and is_binary(uid) do
    parse_slash(payload, payload)
  end

  def parse_inbound(_opts, %{"type" => "event_callback", "event" => event} = payload)
      when is_map(event) do
    user = if is_binary(event["user"]), do: event["user"], else: "unknown"
    text = if is_binary(event["text"]), do: event["text"], else: nil

    thread_id =
      if is_binary(event["thread_ts"]) and event["thread_ts"] != "",
        do: event["thread_ts"],
        else: nil

    received_at =
      case event["ts"] do
        ts when is_binary(ts) ->
          case Float.parse(ts) do
            {n, _} -> Helpers.iso_from_unix_sec(n)
            _ -> Helpers.iso_now()
          end

        _ ->
          Helpers.iso_now()
      end

    Helpers.compact(%{
      "from" => user,
      "channel" => "slack",
      "text" => text,
      "thread_id" => thread_id,
      "payload" => payload,
      "receivedAt" => received_at
    })
  end

  def parse_inbound(_opts, _payload),
    do: raise(ArgumentError, "Slack parseInbound: unrecognised payload shape")

  defp parse_slash(fields, raw_payload) do
    cmd = fields["command"] || "/unknown"
    txt = fields["text"] || ""

    %{
      "from" => fields["user_id"] || "unknown",
      "channel" => "slack",
      "text" => String.trim("#{cmd} #{txt}"),
      "payload" => raw_payload,
      "receivedAt" => Helpers.iso_now()
    }
  end
end

defmodule Molecule.Channel.Telegram do
  @behaviour Molecule.Channel
  alias Molecule.Channel.Helpers

  @default_base "https://api.telegram.org"
  @features %{
    "text" => true,
    "buttons" => true,
    "attachments" => true,
    "threads" => true,
    "signedWebhooks" => false
  }

  def name(_opts \\ []), do: "telegram"
  @impl true
  def list_supported_features(_opts \\ []), do: @features

  @impl true
  def send_message(opts, to, msg) do
    token = opts[:bot_token] || System.get_env("CHANNEL_TELEGRAM_BOT_TOKEN")
    if token in [nil, ""], do: raise(RuntimeError, "Telegram bot token is not configured.")

    kind = Helpers.field(msg, :kind)
    text = Helpers.field(msg, :text)
    buttons = Helpers.field(msg, :buttons) || []
    attachments = Helpers.field(msg, :attachments) || []
    thread_id = Helpers.field(msg, :thread_id)
    parse_mode = opts[:default_parse_mode] || "HTML"

    method =
      if kind == "media" and attachments != [] do
        first = hd(attachments)
        ct = Helpers.field(first, :contentType) || ""
        fname = Helpers.field(first, :filename) || ""

        if String.starts_with?(ct, "image/") or
             Regex.match?(~r/\.(png|jpg|jpeg|gif|webp)$/i, fname),
           do: "sendPhoto",
           else: "sendDocument"
      else
        "sendMessage"
      end

    body = %{"chat_id" => to}

    body =
      if thread_id not in [nil, ""] do
        tid =
          case Integer.parse(to_string(thread_id)) do
            {n, ""} -> n
            _ -> thread_id
          end

        Map.put(body, "message_thread_id", tid)
      else
        body
      end

    body = if text not in [nil, ""], do: Map.put(body, "parse_mode", parse_mode), else: body

    body =
      case method do
        "sendMessage" ->
          if text not in [nil, ""], do: Map.put(body, "text", text), else: body

        media_method ->
          first = hd(attachments)
          key = if media_method == "sendPhoto", do: "photo", else: "document"
          url_val = Helpers.field(first, :url)
          caption = text || Helpers.field(first, :caption)

          body
          |> then(fn b -> if url_val not in [nil, ""], do: Map.put(b, key, url_val), else: b end)
          |> then(fn b ->
            if caption not in [nil, ""], do: Map.put(b, "caption", caption), else: b
          end)
      end

    body =
      if buttons != [] do
        kb =
          Enum.map(buttons, fn b ->
            %{"text" => Helpers.field(b, :label), "callback_data" => Helpers.field(b, :value)}
          end)

        Map.put(body, "reply_markup", %{"inline_keyboard" => [kb]})
      else
        body
      end

    base = String.trim_trailing(opts[:api_base_url] || @default_base, "/")
    res = Helpers.request_json(opts, "Telegram", "#{base}/bot#{token}/#{method}", body, [])

    unless res["ok"] == true and not is_nil(res["result"]) do
      raise RuntimeError, "Telegram rejected #{method}."
    end

    result = res["result"]

    delivered =
      case result["date"] do
        d when is_number(d) and d != 0 -> Helpers.iso_from_unix_sec(d)
        _ -> Helpers.iso_now()
      end

    %{"messageId" => to_string(result["message_id"]), "deliveredAt" => delivered}
  end

  @impl true
  def verify_webhook_signature(opts, headers, _body) do
    secret = opts[:webhook_secret] || System.get_env("CHANNEL_TELEGRAM_WEBHOOK_SECRET")
    got = Helpers.header(headers, "x-telegram-bot-api-secret-token")

    if is_binary(secret) and byte_size(secret) > 0 and is_binary(got) do
      Helpers.safe_equal?(got, secret)
    else
      false
    end
  end

  @impl true
  def parse_inbound(_opts, payload) when not is_map(payload),
    do: raise(ArgumentError, "Telegram inbound payload is not an object.")

  def parse_inbound(_opts, payload) do
    msg =
      payload["message"] || payload["edited_message"] || payload["channel_post"] ||
        payload["edited_channel_post"]

    cond do
      is_map(msg) ->
        from = sender_id!(msg["from"] || msg["chat"])

        received_at =
          case msg["date"] do
            d when is_number(d) and d != 0 -> Helpers.iso_from_unix_sec(d)
            _ -> Helpers.iso_now()
          end

        caption = if is_binary(msg["caption"]), do: msg["caption"], else: nil
        text = if is_binary(msg["text"]), do: msg["text"], else: caption

        atts =
          []
          |> then(fn acc ->
            case msg["photo"] do
              list when is_list(list) and list != [] ->
                case List.last(list) do
                  %{"file_id" => fid} = p when is_binary(fid) ->
                    acc ++
                      [
                        Helpers.compact(%{
                          "filename" => p["file_unique_id"] || fid,
                          "contentType" => "image/jpeg",
                          "caption" => caption
                        })
                      ]

                  _ ->
                    acc
                end

              _ ->
                acc
            end
          end)
          |> then(fn acc ->
            case msg["document"] do
              doc when is_map(doc) ->
                acc ++
                  [
                    Helpers.compact(%{
                      "filename" => doc["file_name"],
                      "contentType" => doc["mime_type"],
                      "caption" => caption
                    })
                  ]

              _ ->
                acc
            end
          end)

        thread_id =
          if is_number(msg["message_thread_id"]),
            do: to_string(msg["message_thread_id"]),
            else: nil

        Helpers.compact(%{
          "from" => from,
          "channel" => "telegram",
          "text" => text,
          "attachments" => if(atts != [], do: atts),
          "thread_id" => thread_id,
          "payload" => payload,
          "receivedAt" => received_at
        })

      is_map(payload["callback_query"]) ->
        cb = payload["callback_query"]
        from = sender_id!(cb["from"])
        tid = get_in(cb, ["message", "message_thread_id"])

        Helpers.compact(%{
          "from" => from,
          "channel" => "telegram",
          "text" => if(is_binary(cb["data"]), do: cb["data"]),
          "thread_id" => if(is_number(tid), do: to_string(tid)),
          "payload" => payload,
          "receivedAt" => Helpers.iso_now()
        })

      is_map(payload["inline_query"]) and is_binary(payload["inline_query"]["query"]) ->
        iq = payload["inline_query"]

        %{
          "from" => sender_id!(iq["from"]),
          "channel" => "telegram",
          "text" => iq["query"],
          "payload" => payload,
          "receivedAt" => Helpers.iso_now()
        }

      true ->
        raise ArgumentError, "Telegram inbound payload did not match a supported update variant."
    end
  end

  defp sender_id!(%{"id" => id}) when is_integer(id), do: Integer.to_string(id)

  defp sender_id!(_),
    do: raise(ArgumentError, "Telegram inbound payload has no valid sender id.")
end

defmodule Molecule.Channel.WhatsApp do
  @behaviour Molecule.Channel
  alias Molecule.Channel.Helpers

  @default_base "https://graph.facebook.com"
  @default_version "v22.0"
  @features %{
    "text" => true,
    "buttons" => true,
    "attachments" => true,
    "threads" => false,
    "signedWebhooks" => true
  }

  def name(_opts \\ []), do: "whatsapp"
  @impl true
  def list_supported_features(_opts \\ []), do: @features

  @impl true
  def send_message(opts, to, msg) do
    token = opts[:access_token] || System.get_env("CHANNEL_WHATSAPP_ACCESS_TOKEN")
    phone_id = opts[:phone_number_id] || System.get_env("CHANNEL_WHATSAPP_PHONE_NUMBER_ID")
    if token in [nil, ""], do: raise(RuntimeError, "WhatsApp access token is not configured.")

    if phone_id in [nil, ""],
      do: raise(RuntimeError, "WhatsApp phone-number id is not configured.")

    base = String.trim_trailing(opts[:api_base_url] || @default_base, "/")
    ver = opts[:api_version] || @default_version
    url = "#{base}/#{ver}/#{phone_id}/messages"

    kind = Helpers.field(msg, :kind)
    text = Helpers.field(msg, :text)
    buttons = Helpers.field(msg, :buttons) || []
    attachments = Helpers.field(msg, :attachments) || []
    tpl = get_in(msg, [:payload, :template]) || get_in(msg, ["payload", "template"])

    specific =
      cond do
        is_map(tpl) ->
          params = Helpers.field(tpl, :bodyParameters) || []

          tpl_body =
            %{
              "name" => Helpers.field(tpl, :name),
              "language" => %{"code" => Helpers.field(tpl, :language)}
            }
            |> then(fn m ->
              if params != [] do
                Map.put(m, "components", [
                  %{
                    "type" => "body",
                    "parameters" => Enum.map(params, &%{"type" => "text", "text" => &1})
                  }
                ])
              else
                m
              end
            end)

          %{"type" => "template", "template" => tpl_body}

        kind == "rich" and buttons != [] ->
          interactive =
            Helpers.compact(%{
              "type" => "button",
              "body" => if(text not in [nil, ""], do: %{"text" => text}),
              "action" => %{
                "buttons" =>
                  buttons
                  |> Enum.take(3)
                  |> Enum.map(fn b ->
                    %{
                      "type" => "reply",
                      "reply" => %{
                        "id" => Helpers.field(b, :value),
                        "title" => Helpers.field(b, :label)
                      }
                    }
                  end)
              }
            })

          %{"type" => "interactive", "interactive" => interactive}

        kind == "media" and attachments != [] and
            Helpers.field(hd(attachments), :url) not in [nil, ""] ->
          first = hd(attachments)
          mtype = pick_media_type(first)
          att_cap = Helpers.field(first, :caption)
          cap = if is_nil(att_cap), do: text, else: att_cap

          media_obj =
            %{"link" => Helpers.field(first, :url)}
            |> then(fn m ->
              if mtype not in ["audio", "sticker"] and cap not in [nil, ""],
                do: Map.put(m, "caption", cap),
                else: m
            end)
            |> then(fn m ->
              fname = Helpers.field(first, :filename)

              if mtype == "document" and fname not in [nil, ""],
                do: Map.put(m, "filename", fname),
                else: m
            end)

          %{"type" => mtype, mtype => media_obj}

        true ->
          %{"type" => "text", "text" => %{"body" => text || ""}}
      end

    body =
      Map.merge(
        %{"messaging_product" => "whatsapp", "recipient_type" => "individual", "to" => to},
        specific
      )

    res =
      Helpers.request_json(opts, "WhatsApp", url, body, [
        {"authorization", "Bearer #{token}"}
      ])

    id =
      case res["messages"] do
        [%{"id" => mid} | _] when is_binary(mid) and mid != "" -> mid
        _ -> raise RuntimeError, "WhatsApp Cloud API response did not include a message id."
      end

    %{"messageId" => id, "deliveredAt" => Helpers.iso_now()}
  end

  defp pick_media_type(att) do
    ct = Helpers.field(att, :contentType) || ""
    name = Helpers.field(att, :filename) || Helpers.field(att, :url) || ""

    cond do
      ct == "image/webp" or Regex.match?(~r/\.webp$/i, name) ->
        "sticker"

      String.starts_with?(ct, "image/") or Regex.match?(~r/\.(png|jpe?g|gif)$/i, name) ->
        "image"

      String.starts_with?(ct, "audio/") or Regex.match?(~r/\.(mp3|ogg|amr|aac|m4a)$/i, name) ->
        "audio"

      String.starts_with?(ct, "video/") or Regex.match?(~r/\.(mp4|3gp|mov)$/i, name) ->
        "video"

      true ->
        "document"
    end
  end

  @impl true
  def verify_webhook_signature(opts, headers, body) do
    secret = opts[:app_secret] || System.get_env("CHANNEL_WHATSAPP_APP_SECRET")
    sig_header = Helpers.header(headers, "x-hub-signature-256") || ""

    with true <- is_binary(secret) and byte_size(secret) > 0,
         "sha256=" <> hex <- sig_header do
      expected = Helpers.hmac_sha256_hex(secret, body)
      Helpers.safe_equal?(String.downcase(hex), expected)
    else
      _ -> false
    end
  end

  @impl true
  def parse_inbound(_opts, payload) when not is_map(payload),
    do: raise(ArgumentError, "WhatsApp inbound payload is not an object.")

  def parse_inbound(_opts, payload) do
    value =
      case payload["entry"] do
        [%{"changes" => [%{"value" => v} | _]} | _] when is_map(v) ->
          v

        _ ->
          raise ArgumentError,
                "WhatsApp inbound payload did not match a supported webhook variant."
      end

    case value["messages"] do
      [msg | _] when is_map(msg) ->
        received_at =
          case msg["timestamp"] do
            ts when is_binary(ts) ->
              case Integer.parse(ts) do
                {n, _} -> Helpers.iso_from_unix_sec(n)
                _ -> Helpers.iso_now()
              end

            ts when is_number(ts) ->
              Helpers.iso_from_unix_sec(ts)

            _ ->
              Helpers.iso_now()
          end

        {text, atts} =
          case msg["type"] do
            "text" ->
              {get_in(msg, ["text", "body"]), nil}

            "button" ->
              {get_in(msg, ["button", "payload"]) || get_in(msg, ["button", "text"]), nil}

            "interactive" ->
              inter = msg["interactive"] || %{}
              br = inter["button_reply"] || %{}
              lr = inter["list_reply"] || %{}
              {br["id"] || lr["id"] || br["title"] || lr["title"], nil}

            "location" ->
              loc = msg["location"] || %{}

              parts =
                ["#{loc["latitude"]},#{loc["longitude"]}", loc["name"], loc["address"]]
                |> Enum.reject(&(&1 in [nil, ""]))

              {Enum.join(parts, " "), nil}

            t when t in ["image", "audio", "video", "document", "sticker"] ->
              m = msg[t] || %{}

              att =
                Helpers.compact(%{
                  "filename" => m["filename"],
                  "contentType" => m["mime_type"],
                  "caption" => m["caption"]
                })

              {m["caption"], [att]}

            _ ->
              {nil, nil}
          end

        Helpers.compact(%{
          "from" => msg["from"],
          "channel" => "whatsapp",
          "text" => text,
          "attachments" => atts,
          "payload" => payload,
          "receivedAt" => received_at
        })

      _ ->
        %{
          "from" => get_in(value, ["metadata", "display_phone_number"]) || "",
          "channel" => "whatsapp",
          "payload" => payload,
          "receivedAt" => Helpers.iso_now()
        }
    end
  end
end
