defmodule Molecule.VideoMeetings.Zoom do
  @moduledoc "Zoom Meetings v2 REST API + Server-to-Server OAuth provider."
  @behaviour Molecule.VideoMeetings

  @default_base_url "https://api.zoom.us/v2"
  @default_oauth_url "https://zoom.us/oauth/token"
  @token_table :molecule_zoom_tokens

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

  def create_provider(opts \\ []) do
    access_token_fn = opts[:access_token]
    account_id = opts[:account_id] || System.get_env("ZOOM_ACCOUNT_ID")
    client_id = opts[:client_id] || System.get_env("ZOOM_CLIENT_ID")
    client_secret = opts[:client_secret] || System.get_env("ZOOM_CLIENT_SECRET")

    if is_nil(access_token_fn) and
         (account_id in [nil, ""] or client_id in [nil, ""] or client_secret in [nil, ""]) do
      raise ArgumentError,
            "Zoom credentials are required. Provide config.accessToken, or set config.accountId/clientId/clientSecret (or ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET)."
    end

    opts
    |> Keyword.put_new(:account_id, account_id)
    |> Keyword.put_new(:client_id, client_id)
    |> Keyword.put_new(:client_secret, client_secret)
    |> Keyword.put_new(:base_url, @default_base_url)
    |> Keyword.put_new(:oauth_url, @default_oauth_url)
  end

  defp field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  defp field(_, _), do: nil
  defp compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  defp get_token(opts) do
    case opts[:access_token] do
      fun when is_function(fun, 0) -> fun.()
      str when is_binary(str) -> str
      nil -> fetch_oauth_token(opts)
    end
  end

  defp fetch_oauth_token(opts) do
    ensure_table()
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    cache_key = {opts[:account_id], opts[:client_id], Keyword.get(opts, :instance_key, :default)}

    case :ets.lookup(@token_table, cache_key) do
      [{^cache_key, token, exp_ms}] when exp_ms > now_ms ->
        token

      _ ->
        oauth_url = opts[:oauth_url] || @default_oauth_url

        url =
          "#{oauth_url}?grant_type=account_credentials&account_id=#{URI.encode_www_form(opts[:account_id])}"

        auth = "Basic " <> Base.encode64("#{opts[:client_id]}:#{opts[:client_secret]}")

        req_opts =
          [
            method: :post,
            url: url,
            headers: [
              {"authorization", auth},
              {"content-type", "application/x-www-form-urlencoded"}
            ],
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
              raise RuntimeError, "Zoom OAuth token response did not include an access_token."
            end

            expires_in = (is_map(parsed) && parsed["expires_in"]) || 3300
            ttl_ms = max(0, expires_in - 60) * 1000
            :ets.insert(@token_table, {cache_key, token, now_ms + trunc(ttl_ms)})
            token

          {:ok, %{status: status}} ->
            reason = Plug.Conn.Status.reason_phrase(status)
            raise RuntimeError, "Zoom OAuth token request failed (#{status}): #{reason}"

          {:error, reason} ->
            raise RuntimeError, "Zoom OAuth token request failed: #{inspect(reason)}"
        end
    end
  end

  defp request(opts, method, path, extra \\ []) do
    opts = create_provider(opts)
    token = get_token(opts)
    base = String.trim_trailing(opts[:base_url] || @default_base_url, "/")
    body = Keyword.get(extra, :body)

    headers =
      [{"authorization", "Bearer " <> token}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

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
        case Keyword.get(extra, :params) do
          nil -> o
          p -> Keyword.put(o, :params, Enum.reject(p, fn {_, v} -> is_nil(v) end))
        end
      end)
      |> then(fn o -> if body != nil, do: Keyword.put(o, :body, Jason.encode!(body)), else: o end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: 204}} ->
        {:ok, nil}

      {:ok, %{status: status, body: resp}} when status in 200..299 ->
        {:ok, resp}

      {:ok, %{status: status, body: resp}} ->
        detail =
          (is_map(resp) && (resp["message"] || resp["error"])) ||
            Plug.Conn.Status.reason_phrase(status)

        {:error, status, "Zoom request failed (#{status}): #{detail}"}

      {:error, reason} ->
        {:error, 0, "Zoom request failed: #{inspect(reason)}"}
    end
  end

  defp to_zoom_payload(input) do
    start_time = field(input, :startTime)

    type_code =
      case field(input, :type) do
        "instant" -> 1
        "scheduled" -> 2
        "recurring" -> 8
        nil -> if(start_time != nil, do: 2, else: 1)
        _ -> 2
      end

    settings =
      case field(input, :settings) do
        s when is_map(s) ->
          extra = field(s, :extra) || %{}

          base =
            compact(%{
              "host_video" => field(s, :hostVideo),
              "participant_video" => field(s, :participantVideo),
              "join_before_host" => field(s, :joinBeforeHost),
              "mute_upon_entry" => field(s, :muteUponEntry),
              "waiting_room" => field(s, :waitingRoom),
              "auto_recording" => field(s, :autoRecording)
            })

          merged = Map.merge(base, extra)
          if map_size(merged) > 0, do: merged

        _ ->
          nil
      end

    compact(%{
      "topic" => field(input, :topic),
      "type" => if(field(input, :type) != nil or start_time != nil, do: type_code),
      "start_time" => start_time,
      "duration" => field(input, :durationMinutes),
      "timezone" => field(input, :timezone),
      "password" => field(input, :password),
      "agenda" => field(input, :agenda),
      "settings" => settings
    })
  end

  defp from_zoom_meeting(raw) do
    type =
      case raw["type"] do
        1 -> "instant"
        t when t in [3, 8] -> "recurring"
        _ -> "scheduled"
      end

    settings =
      case raw["settings"] do
        s when is_map(s) ->
          mapped =
            compact(%{
              "hostVideo" => s["host_video"],
              "participantVideo" => s["participant_video"],
              "joinBeforeHost" => s["join_before_host"],
              "muteUponEntry" => s["mute_upon_entry"],
              "waitingRoom" => s["waiting_room"],
              "autoRecording" => s["auto_recording"]
            })

          if map_size(mapped) > 0, do: mapped

        _ ->
          nil
      end

    id_str = to_string(raw["id"])

    start_iso =
      case raw["start_time"] do
        s when is_binary(s) and s != "" ->
          case DateTime.from_iso8601(s) do
            {:ok, dt, _} ->
              dt
              |> DateTime.truncate(:millisecond)
              |> then(fn d -> %{d | microsecond: {elem(d.microsecond, 0), 3}} end)
              |> DateTime.to_iso8601()

            _ ->
              s
          end

        _ ->
          nil
      end

    compact(%{
      "id" => id_str,
      "meetingCode" => id_str,
      "topic" => raw["topic"] || "",
      "type" => type,
      "joinUrl" => raw["join_url"],
      "startUrl" => raw["start_url"],
      "startTime" => start_iso,
      "durationMinutes" => raw["duration"],
      "timezone" => raw["timezone"],
      "password" => raw["password"],
      "agenda" => raw["agenda"],
      "settings" => settings
    })
  end

  @impl true
  def create_meeting(opts \\ [], options, user_id \\ "me") do
    uid = user_id || "me"
    payload = to_zoom_payload(options)
    payload = Map.put_new(payload, "type", if(field(options, :startTime), do: 2, else: 1))

    case request(opts, :post, "/users/#{URI.encode_www_form(uid)}/meetings", body: payload) do
      {:ok, raw} -> from_zoom_meeting(raw)
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def get_meeting(opts \\ [], meeting_id) do
    case request(opts, :get, "/meetings/#{URI.encode_www_form(to_string(meeting_id))}") do
      {:ok, raw} -> from_zoom_meeting(raw)
      {:error, 404, _} -> nil
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def update_meeting(opts \\ [], meeting_id, patch) do
    case request(opts, :patch, "/meetings/#{URI.encode_www_form(to_string(meeting_id))}",
           body: to_zoom_payload(patch)
         ) do
      {:ok, _} -> get_meeting(opts, meeting_id)
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def delete_meeting(opts \\ [], meeting_id) do
    case request(opts, :delete, "/meetings/#{URI.encode_www_form(to_string(meeting_id))}") do
      {:ok, _} -> :ok
      {:error, 404, _} -> :ok
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def list_meetings(opts \\ [], user_id, options \\ %{}) do
    options = options || %{}

    zoom_type =
      case field(options, :type) do
        "instant" -> "live"
        "recurring" -> "scheduled"
        t when t in ["scheduled", "live", "upcoming"] -> t
        _ -> "scheduled"
      end

    params = [
      type: zoom_type,
      page_size: field(options, :pageSize),
      next_page_token: field(options, :nextPageToken)
    ]

    case request(opts, :get, "/users/#{URI.encode_www_form(user_id)}/meetings", params: params) do
      {:ok, raw} ->
        compact(%{
          "meetings" => Enum.map(raw["meetings"] || [], &from_zoom_meeting/1),
          "nextPageToken" =>
            if(raw["next_page_token"] not in [nil, ""], do: raw["next_page_token"])
        })

      {:error, _, msg} ->
        raise RuntimeError, msg
    end
  end
end

defmodule Molecule.VideoRooms.DailyCo do
  @moduledoc "Daily.co REST API video rooms, tokens, and recordings provider."
  @behaviour Molecule.VideoRooms

  @default_base_url "https://api.daily.co/v1"

  def create_provider(opts \\ []) do
    api_key = opts[:api_key] || System.get_env("DAILY_CO_API_KEY")

    if api_key in [nil, ""] do
      raise ArgumentError,
            "Daily.co apiKey is required. Set config.apiKey or the DAILY_CO_API_KEY environment variable."
    end

    opts
    |> Keyword.put(:api_key, api_key)
    |> Keyword.put_new(:base_url, @default_base_url)
  end

  defp field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  defp field(_, _), do: nil
  defp compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  defp to_unix_sec(nil), do: nil
  defp to_unix_sec(n) when is_integer(n), do: n

  defp to_unix_sec(s) when is_binary(s) do
    {:ok, dt, _} = DateTime.from_iso8601(s)
    DateTime.to_unix(dt, :second)
  end

  defp request(opts, method, path, extra \\ []) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:base_url] || @default_base_url, "/")
    body = Keyword.get(extra, :body)

    headers =
      [{"authorization", "Bearer " <> opts[:api_key]}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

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
      {:ok, %{status: status, body: resp}} when status in 200..299 ->
        {:ok, resp}

      {:ok, %{status: status, body: resp}} ->
        detail =
          (is_map(resp) && (resp["error"] || resp["info"])) ||
            Plug.Conn.Status.reason_phrase(status)

        {:error, status, "Daily.co request failed (#{status}): #{detail}"}

      {:error, reason} ->
        {:error, 0, "Daily.co request failed: #{inspect(reason)}"}
    end
  end

  defp map_room(raw, requested_recording \\ nil) do
    cfg = raw["config"] || %{}
    exp = cfg["exp"]
    enable_rec = cfg["enable_recording"]

    rec =
      cond do
        enable_rec != nil -> enable_rec != "off"
        requested_recording == false -> false
        true -> nil
      end

    compact(%{
      "name" => raw["name"],
      "url" => raw["url"],
      "privacy" => raw["privacy"],
      "expiresAt" =>
        if(is_integer(exp), do: DateTime.from_unix!(exp, :second) |> DateTime.to_iso8601()),
      "maxParticipants" => cfg["max_participants"],
      "recording" => rec
    })
  end

  @impl true
  def create_room(opts \\ [], options \\ %{}) do
    options = options || %{}
    rec = field(options, :recording)

    props =
      compact(%{
        "exp" => to_unix_sec(field(options, :expiresAt)),
        "max_participants" => field(options, :maxParticipants),
        "enable_recording" => if(rec == true, do: "cloud")
      })

    props =
      if rec == false, do: Map.put(props, "enable_recording", nil), else: props

    body =
      compact(%{
        "name" => field(options, :name),
        "privacy" => field(options, :privacy),
        "properties" => if(map_size(props) > 0, do: props)
      })

    case request(opts, :post, "/rooms", body: body) do
      {:ok, raw} -> map_room(raw, rec)
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def delete_room(opts \\ [], name) do
    case request(opts, :delete, "/rooms/#{URI.encode_www_form(name)}") do
      {:ok, _} -> :ok
      {:error, 404, _} -> :ok
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def get_room(opts \\ [], name) do
    case request(opts, :get, "/rooms/#{URI.encode_www_form(name)}") do
      {:ok, raw} -> map_room(raw)
      {:error, 404, _} -> nil
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def create_meeting_token(opts \\ [], room_name, options \\ %{}) do
    options = options || %{}

    props =
      compact(%{
        "room_name" => room_name,
        "is_owner" => field(options, :isOwner),
        "user_name" => field(options, :userName),
        "exp" => to_unix_sec(field(options, :expiresAt))
      })

    case request(opts, :post, "/meeting-tokens", body: %{"properties" => props}) do
      {:ok, raw} -> raw["token"]
      {:error, _, msg} -> raise RuntimeError, msg
    end
  end

  @impl true
  def list_recordings(opts \\ [], room_name) do
    case request(opts, :get, "/recordings?room_name=#{URI.encode_www_form(room_name)}") do
      {:ok, raw} ->
        Enum.map(raw["data"] || [], fn r ->
          status =
            case r["status"] do
              s when s in ["finished", "ready"] -> "ready"
              s when s in ["in-progress", "processing"] -> "processing"
              s when s in ["failed", "canceled"] -> "failed"
              "deleted" -> "deleted"
              _ -> "processing"
            end

          start_ts = r["start_ts"]

          compact(%{
            "id" => r["id"],
            "roomName" => r["room_name"],
            "startedAt" =>
              if(is_integer(start_ts),
                do: DateTime.from_unix!(start_ts, :second) |> DateTime.to_iso8601()
              ),
            "duration" => r["duration"],
            "status" => status,
            "downloadUrl" => r["download_link"]
          })
        end)

      {:error, _, msg} ->
        raise RuntimeError, msg
    end
  end
end

defmodule Molecule.VideoRooms.LiveKit do
  @moduledoc "LiveKit Twirp RoomService/Egress RPC + HS256 JWT meeting-token provider."
  @behaviour Molecule.VideoRooms
  alias Molecule.OAuth.Crypto

  @default_token_ttl 21_600

  def normalise_host(raw) do
    trimmed = String.trim_trailing(raw, "/")

    cond do
      String.starts_with?(trimmed, "wss://") ->
        {"https://" <> String.replace_prefix(trimmed, "wss://", ""), trimmed}

      String.starts_with?(trimmed, "ws://") ->
        {"http://" <> String.replace_prefix(trimmed, "ws://", ""), trimmed}

      String.starts_with?(trimmed, "https://") ->
        {trimmed, "wss://" <> String.replace_prefix(trimmed, "https://", "")}

      String.starts_with?(trimmed, "http://") ->
        {trimmed, "ws://" <> String.replace_prefix(trimmed, "http://", "")}

      true ->
        {"https://" <> trimmed, "wss://" <> trimmed}
    end
  end

  def create_provider(opts \\ []) do
    host = opts[:host] || System.get_env("LIVEKIT_URL")
    api_key = opts[:api_key] || System.get_env("LIVEKIT_API_KEY")
    api_secret = opts[:api_secret] || System.get_env("LIVEKIT_API_SECRET")

    if host in [nil, ""] do
      raise ArgumentError,
            "LiveKit host is required. Set config.host or the LIVEKIT_URL environment variable."
    end

    if api_key in [nil, ""] do
      raise ArgumentError,
            "LiveKit apiKey is required. Set config.apiKey or the LIVEKIT_API_KEY environment variable."
    end

    if api_secret in [nil, ""] do
      raise ArgumentError,
            "LiveKit apiSecret is required. Set config.apiSecret or the LIVEKIT_API_SECRET environment variable."
    end

    {http_url, ws_url} = normalise_host(host)

    opts
    |> Keyword.put(:http_url, http_url)
    |> Keyword.put(:ws_url, ws_url)
    |> Keyword.put(:api_key, api_key)
    |> Keyword.put(:api_secret, api_secret)
    |> Keyword.put_new(:default_token_ttl, @default_token_ttl)
  end

  defp field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  defp field(_, _), do: nil
  defp compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  defp sign_hs256_jwt(claims, secret) do
    h = Crypto.base64url_encode(Jason.encode!(%{"alg" => "HS256", "typ" => "JWT"}))
    p = Crypto.base64url_encode(Jason.encode!(claims))
    signing_input = h <> "." <> p
    sig = :crypto.mac(:hmac, :sha256, secret, signing_input)
    signing_input <> "." <> Crypto.base64url_encode(sig)
  end

  defp to_ttl_seconds(nil, _now_sec), do: nil

  defp to_ttl_seconds(exp, now_sec) do
    exp_sec =
      cond do
        is_integer(exp) ->
          exp

        is_binary(exp) ->
          {:ok, dt, _} = DateTime.from_iso8601(exp)
          DateTime.to_unix(dt, :second)
      end

    max(1, exp_sec - now_sec)
  end

  defp redact(msg, secret) do
    if is_binary(secret) and secret != "",
      do: String.replace(msg, secret, "[redacted]"),
      else: msg
  end

  defp twirp(opts, service, method, body, grant) do
    now_sec = opts[:now_seconds] || System.system_time(:second)

    admin_jwt =
      sign_hs256_jwt(
        %{
          "iss" => opts[:api_key],
          "nbf" => now_sec,
          "exp" => now_sec + 600,
          "video" => grant
        },
        opts[:api_secret]
      )

    url = "#{opts[:http_url]}/twirp/#{service}/#{method}"

    req_opts =
      [
        method: :post,
        url: url,
        headers: [
          {"authorization", "Bearer " <> admin_jwt},
          {"content-type", "application/json"}
        ],
        body: Jason.encode!(body),
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: resp}} when status in 200..299 ->
        {:ok, resp}

      {:ok, %{status: status, body: resp}} ->
        code = is_map(resp) && resp["code"]
        msg = (is_map(resp) && resp["msg"]) || "HTTP #{status}"
        {:error, code, msg}

      {:error, reason} ->
        {:error, nil, inspect(reason)}
    end
  end

  @impl true
  def create_room(opts \\ [], options \\ %{}) do
    opts = create_provider(opts)
    options = options || %{}

    if field(options, :privacy) == "public" do
      raise ArgumentError,
            "LiveKit does not support public (URL-joinable) rooms: every join requires a meeting token from createMeetingToken(). Use privacy: 'private' (the default enforced by this bond) or omit it."
    end

    recording = field(options, :recording) == true
    rec_egress = opts[:recording_egress]

    if recording and is_nil(rec_egress) do
      raise ArgumentError,
            "LiveKit recording was requested (recording: true) but no egress output is configured. Set config.recordingEgress to a LiveKit RoomEgress with a storage destination (S3 / GCP / Azure / AliOSS file output, or a stream/segment output). LiveKit cannot record without a storage output."
    end

    now_sec = opts[:now_seconds] || System.system_time(:second)

    name =
      field(options, :name) ||
        "room-#{System.system_time(:millisecond)}-#{:rand.uniform(999_999)}"

    egress_cfg =
      cond do
        not recording -> nil
        is_function(rec_egress, 1) -> rec_egress.(name)
        true -> rec_egress
      end

    body =
      compact(%{
        "name" => name,
        "max_participants" => field(options, :maxParticipants),
        "empty_timeout" => to_ttl_seconds(field(options, :expiresAt), now_sec),
        "egress" => egress_cfg
      })

    case twirp(opts, "livekit.RoomService", "CreateRoom", body, %{"roomCreate" => true}) do
      {:ok, raw} ->
        room_name = raw["name"] || name

        owner_token =
          create_meeting_token(opts, room_name, %{
            isOwner: true,
            expiresAt: field(options, :expiresAt)
          })

        compact(%{
          "id" => raw["sid"] || room_name,
          "name" => room_name,
          "url" => opts[:ws_url],
          "privacy" => "private",
          "expiresAt" => field(options, :expiresAt),
          "maxParticipants" => raw["max_participants"] || field(options, :maxParticipants),
          "recording" => if(recording, do: true),
          "token" => owner_token
        })

      {:error, _, msg} ->
        raise RuntimeError, "LiveKit createRoom failed: " <> redact(msg, opts[:api_secret])
    end
  end

  @impl true
  def delete_room(opts \\ [], name) do
    opts = create_provider(opts)

    case twirp(opts, "livekit.RoomService", "DeleteRoom", %{"room" => name}, %{
           "roomCreate" => true
         }) do
      {:ok, _} ->
        :ok

      {:error, code, msg} ->
        lower = String.downcase(msg)

        if code == "not_found" or
             String.contains?(lower, "not_found") or
             String.contains?(lower, "not found") or
             String.contains?(lower, "does not exist") or
             Regex.match?(~r/\b404\b/, lower) do
          :ok
        else
          raise RuntimeError, "LiveKit deleteRoom failed: " <> redact(msg, opts[:api_secret])
        end
    end
  end

  @impl true
  def get_room(opts \\ [], name) do
    opts = create_provider(opts)

    case twirp(opts, "livekit.RoomService", "ListRooms", %{"names" => [name]}, %{
           "roomList" => true
         }) do
      {:ok, raw} ->
        case Enum.find(raw["rooms"] || [], &(&1["name"] == name)) do
          nil ->
            nil

          r ->
            compact(%{
              "id" => r["sid"] || r["name"],
              "name" => r["name"],
              "url" => opts[:ws_url],
              "privacy" => "private",
              "maxParticipants" => r["max_participants"]
            })
        end

      {:error, _, msg} ->
        raise RuntimeError, "LiveKit getRoom failed: " <> redact(msg, opts[:api_secret])
    end
  end

  @impl true
  def create_meeting_token(opts \\ [], room_name, options \\ %{}) do
    opts = create_provider(opts)
    options = options || %{}
    now_sec = opts[:now_seconds] || System.system_time(:second)
    ttl = to_ttl_seconds(field(options, :expiresAt), now_sec) || opts[:default_token_ttl]
    user_name = field(options, :userName)
    is_owner = field(options, :isOwner) == true
    sub = if is_binary(user_name) and user_name != "", do: user_name, else: Ecto.UUID.generate()

    claims =
      compact(%{
        "iss" => opts[:api_key],
        "sub" => sub,
        "name" => user_name,
        "nbf" => now_sec,
        "exp" => now_sec + ttl,
        "video" => %{
          "room" => room_name,
          "roomJoin" => true,
          "roomAdmin" => is_owner,
          "canPublish" => true,
          "canSubscribe" => true,
          "canPublishData" => true,
          "canUpdateOwnMetadata" => is_owner
        }
      })

    sign_hs256_jwt(claims, opts[:api_secret])
  end

  @impl true
  def list_recordings(opts \\ [], room_name) do
    opts = create_provider(opts)

    case twirp(opts, "livekit.Egress", "ListEgress", %{"room_name" => room_name}, %{
           "roomRecord" => true
         }) do
      {:ok, raw} ->
        Enum.map(raw["items"] || [], fn item ->
          status =
            case item["status"] do
              s when s in [0, 1, 2, "EGRESS_STARTING", "EGRESS_ACTIVE", "EGRESS_ENDING"] ->
                "processing"

              s when s in [3, "EGRESS_COMPLETE"] ->
                "ready"

              s when s in [4, 5, 6, "EGRESS_FAILED", "EGRESS_ABORTED", "EGRESS_LIMIT_REACHED"] ->
                "failed"

              _ ->
                "processing"
            end

          started_raw = item["started_at"]

          started_at =
            cond do
              is_integer(started_raw) and started_raw > 100_000_000_000_000 ->
                DateTime.from_unix!(div(started_raw, 1_000_000), :millisecond)
                |> DateTime.to_iso8601()

              is_integer(started_raw) and started_raw > 0 ->
                DateTime.from_unix!(started_raw, :second) |> DateTime.to_iso8601()

              true ->
                nil
            end

          file_res = List.first(item["file_results"] || [])
          dur_ns = is_map(file_res) && file_res["duration"]
          dur = if is_integer(dur_ns), do: dur_ns / 1_000_000_000

          compact(%{
            "id" => item["egress_id"],
            "roomName" => item["room_name"] || room_name,
            "startedAt" => started_at,
            "duration" => dur,
            "status" => status,
            "downloadUrl" => is_map(file_res) && file_res["location"]
          })
        end)

      {:error, _, msg} ->
        raise RuntimeError, "LiveKit listRecordings failed: " <> redact(msg, opts[:api_secret])
    end
  end
end
