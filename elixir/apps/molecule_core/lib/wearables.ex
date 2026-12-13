defmodule Molecule.Wearable.Shared do
  @moduledoc false

  def field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  def field(_, _), do: nil
  def compact(map) when is_map(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)
  def base64url_encode(bin), do: Base.url_encode64(bin, padding: false)

  def sha256_base64url(str) when is_binary(str) do
    :crypto.hash(:sha256, str) |> base64url_encode()
  end

  def validate_common_options!(opts, name) do
    if opts[:redirect_uri] in [nil, ""] do
      raise ArgumentError, "#{name} bond is missing required option: redirectUri"
    end

    if is_nil(opts[:credentials_store]) do
      raise ArgumentError, "#{name} bond is missing required option: credentialsStore"
    end
  end

  def with_auth(opts, name, provider_name, user_id, scope, refresh_fn, call_fn) do
    store = opts[:credentials_store]
    conn = store.read.(user_id, provider_name)

    unless conn do
      raise RuntimeError, "#{name} connection not found for user '#{user_id}'"
    end

    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    exp = field(conn, :expiresAt)

    {active_conn, refreshed?} =
      if is_integer(exp) and exp <= now_ms do
        new_conn = refresh_fn.(conn)
        store.write.(provider_name, new_conn)
        {new_conn, true}
      else
        {conn, false}
      end

    case call_fn.(active_conn) do
      {:ok, result} ->
        result

      {:error, 401, _} when not refreshed? ->
        new_conn = refresh_fn.(active_conn)
        store.write.(provider_name, new_conn)

        case call_fn.(new_conn) do
          {:ok, result} -> result
          {:error, status, code} -> raise RuntimeError, format_err(name, scope, status, code)
        end

      {:error, status, code} ->
        raise RuntimeError, format_err(name, scope, status, code)
    end
  end

  defp format_err(name, scope, status, code) do
    parts =
      ["#{name} #{scope} failed"] ++
        if(status && status > 0, do: ["status=#{status}"], else: []) ++
        if(code, do: ["code=#{code}"], else: [])

    Enum.join(parts, " ")
  end

  def http_get(opts, url, access_token, extra_headers \\ []) do
    headers =
      [{"accept", "application/json"}, {"authorization", "Bearer " <> access_token}] ++
        extra_headers

    req_opts =
      [
        method: :get,
        url: url,
        headers: headers,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 -> {:ok, body}
      {:ok, %{status: status}} -> {:error, status, nil}
      {:error, %{reason: :timeout}} -> {:error, 0, "timeout"}
      {:error, _} -> {:error, 0, "network"}
    end
  end
end

defmodule Molecule.Wearable.Fitbit do
  @moduledoc "Fitbit Web API + OAuth2 PKCE wearable provider."
  @behaviour Molecule.Wearable
  alias Molecule.Wearable.Shared

  @provider_name "fitbit"
  @default_api_base "https://api.fitbit.com/1"
  @default_authorize_url "https://www.fitbit.com/oauth2/authorize"
  @default_token_url "https://api.fitbit.com/oauth2/token"
  @default_revoke_url "https://api.fitbit.com/oauth2/revoke"
  @default_scopes ~w(activity heartrate sleep weight profile)

  def provider_name, do: @provider_name
  defdelegate base64url_encode(bin), to: Shared
  defdelegate sha256_base64url(str), to: Shared

  def create_provider(opts) do
    Shared.validate_common_options!(opts, "Fitbit")
    client_id = opts[:client_id] || System.get_env("OAUTH_FITBIT_CLIENT_ID")

    if client_id in [nil, ""] do
      raise ArgumentError, "Fitbit bond is missing OAUTH_FITBIT_CLIENT_ID (or clientId option)."
    end

    opts
    |> Keyword.put(:client_id, client_id)
    |> Keyword.put_new(:client_secret, System.get_env("OAUTH_FITBIT_CLIENT_SECRET"))
    |> Keyword.put_new(:api_base_url, @default_api_base)
    |> Keyword.put_new(:authorize_url, @default_authorize_url)
    |> Keyword.put_new(:token_url, @default_token_url)
    |> Keyword.put_new(:revoke_url, @default_revoke_url)
    |> Keyword.put_new(:scopes, @default_scopes)
  end

  def start_authorize(opts) do
    opts = create_provider(opts)
    vstore = opts[:code_verifier_store]

    if is_nil(vstore) do
      raise ArgumentError,
            "Fitbit bond requires `codeVerifierStore` to call startAuthorize (Fitbit enforces OAuth 2.0 PKCE)."
    end

    verifier = Shared.base64url_encode(:crypto.strong_rand_bytes(32))
    state = Shared.base64url_encode(:crypto.strong_rand_bytes(16))
    challenge = Shared.sha256_base64url(verifier)
    vstore.set.(state, verifier)

    query =
      URI.encode_query(%{
        "response_type" => "code",
        "client_id" => opts[:client_id],
        "redirect_uri" => opts[:redirect_uri],
        "scope" => Enum.join(opts[:scopes], " "),
        "code_challenge" => challenge,
        "code_challenge_method" => "S256",
        "state" => state
      })

    %{"url" => opts[:authorize_url] <> "?" <> query, "state" => state}
  end

  defp token_request(opts, scope, form_fields) do
    secret = opts[:client_secret]

    {headers, body_fields} =
      if is_binary(secret) and secret != "" do
        auth = "Basic " <> Base.encode64("#{opts[:client_id]}:#{secret}")
        {[{"authorization", auth}, {"accept", "application/json"}], form_fields}
      else
        {[{"accept", "application/json"}], Keyword.put(form_fields, :client_id, opts[:client_id])}
      end

    req_opts =
      [
        method: :post,
        url: opts[:token_url],
        headers: headers,
        form: body_fields,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        if body["access_token"] in [nil, ""] or body["refresh_token"] in [nil, ""] do
          raise RuntimeError, "Fitbit #{scope} failed: malformed token response"
        end

        body

      {:ok, %{status: status}} ->
        raise RuntimeError, "Fitbit #{scope} failed status=#{status}"

      {:error, _} ->
        raise RuntimeError, "Fitbit #{scope} failed"
    end
  end

  def connect_with_verifier(opts, user_id, code, verifier) do
    opts = create_provider(opts)

    body =
      token_request(opts, "connect",
        grant_type: "authorization_code",
        code: code,
        redirect_uri: opts[:redirect_uri],
        code_verifier: verifier
      )

    now_ms = opts[:now_ms] || System.system_time(:millisecond)

    conn =
      Shared.compact(%{
        "userId" => user_id,
        "provider" => @provider_name,
        "providerAccountId" => body["user_id"] || "",
        "accessToken" => body["access_token"],
        "refreshToken" => body["refresh_token"],
        "expiresAt" =>
          if(is_number(body["expires_in"]), do: now_ms + trunc(body["expires_in"] * 1000)),
        "scopes" =>
          if(is_binary(body["scope"]), do: String.split(body["scope"], ~r/\s+/, trim: true))
      })

    opts[:credentials_store].write.(@provider_name, conn)
    conn
  end

  @impl true
  def connect(opts, user_id, code) do
    opts = create_provider(opts)
    vstore = opts[:code_verifier_store]

    if is_nil(vstore) do
      raise ArgumentError, "Fitbit bond requires `codeVerifierStore` to call connect."
    end

    verifier = vstore.take.(code)

    if verifier in [nil, ""] do
      raise RuntimeError, "Fitbit connect failed: no PKCE verifier found for supplied code."
    end

    connect_with_verifier(opts, user_id, code, verifier)
  end

  @impl true
  def refresh_connection(opts, user_id) do
    opts = create_provider(opts)
    conn = opts[:credentials_store].read.(user_id, @provider_name)

    unless conn do
      raise RuntimeError, "Fitbit connection not found for user '#{user_id}'"
    end

    new_conn = do_refresh(opts, conn)
    opts[:credentials_store].write.(@provider_name, new_conn)
    new_conn
  end

  defp do_refresh(opts, conn) do
    body =
      token_request(opts, "refreshConnection",
        grant_type: "refresh_token",
        refresh_token: Shared.field(conn, :refreshToken)
      )

    now_ms = opts[:now_ms] || System.system_time(:millisecond)

    Shared.compact(%{
      "userId" => Shared.field(conn, :userId),
      "provider" => @provider_name,
      "providerAccountId" => body["user_id"] || Shared.field(conn, :providerAccountId) || "",
      "accessToken" => body["access_token"],
      "refreshToken" => body["refresh_token"],
      "expiresAt" =>
        if(is_number(body["expires_in"]), do: now_ms + trunc(body["expires_in"] * 1000)),
      "scopes" => Shared.field(conn, :scopes)
    })
  end

  @impl true
  def disconnect(opts, user_id) do
    opts = create_provider(opts)
    store = opts[:credentials_store]
    conn = store.read.(user_id, @provider_name)

    if conn do
      try do
        secret = opts[:client_secret]

        {headers, form} =
          if is_binary(secret) and secret != "" do
            auth = "Basic " <> Base.encode64("#{opts[:client_id]}:#{secret}")
            {[{"authorization", auth}], [token: Shared.field(conn, :accessToken)]}
          else
            {[], [token: Shared.field(conn, :accessToken), client_id: opts[:client_id]]}
          end

        req_opts =
          [
            method: :post,
            url: opts[:revoke_url],
            headers: headers,
            form: form,
            retry: false,
            redirect: false
          ]
          |> Keyword.merge(Keyword.take(opts, [:plug]))
          |> Molecule.Services.connection()

        Req.request(req_opts)
      rescue
        _ -> :ok
      end
    end

    store.remove.(user_id, @provider_name)
    :ok
  end

  def map_sleep_stage(level) do
    case String.downcase(to_string(level || "")) do
      s when s in ["wake", "awake"] -> "awake"
      "light" -> "light"
      "deep" -> "deep"
      "rem" -> "rem"
      "restless" -> "restless"
      "asleep" -> "asleep"
      _ -> "unknown"
    end
  end

  def from_fitbit_activity(raw, date) do
    summary = raw["summary"] || %{}
    dists = summary["distances"] || []

    dist_km =
      case Enum.find(dists, &(&1["activity"] == "total")) do
        %{"distance" => d} when is_number(d) -> d
        _ -> Enum.reduce(dists, 0, fn d, acc -> acc + (d["distance"] || 0) end)
      end

    active_mins =
      (summary["fairlyActiveMinutes"] || 0) +
        (summary["veryActiveMinutes"] || 0) +
        (summary["lightlyActiveMinutes"] || 0)

    Shared.compact(%{
      "date" => date,
      "steps" => summary["steps"] || 0,
      "distanceMeters" => round(dist_km * 1000),
      "caloriesOut" => summary["caloriesOut"] || 0,
      "activeMinutes" => active_mins,
      "floors" => summary["floors"],
      "elevationMeters" => summary["elevation"],
      "restingHeartRate" => summary["restingHeartRate"]
    })
  end

  def from_fitbit_sleep(raw) do
    (raw["sleep"] || [])
    |> Enum.map(fn s ->
      dur_ms = s["duration"] || 0
      in_bed = s["timeInBed"] || round(dur_ms / 60_000)
      eff = s["efficiency"] || 100
      asleep = s["minutesAsleep"] || round(dur_ms / 60_000 * eff / 100)
      levels = s["levels"] || %{}
      summary = levels["summary"] || %{}

      stage_summary =
        Shared.compact(%{
          "awake" =>
            get_in(summary, ["wake", "minutes"]) || get_in(summary, ["awake", "minutes"]),
          "light" => get_in(summary, ["light", "minutes"]),
          "deep" => get_in(summary, ["deep", "minutes"]),
          "rem" => get_in(summary, ["rem", "minutes"]),
          "restless" => get_in(summary, ["restless", "minutes"])
        })

      segments =
        case levels["data"] do
          list when is_list(list) and list != [] ->
            Enum.map(list, fn seg ->
              %{
                "start" => seg["dateTime"],
                "durationSeconds" => seg["seconds"] || 0,
                "stage" => map_sleep_stage(seg["level"])
              }
            end)

          _ ->
            nil
        end

      Shared.compact(%{
        "id" => to_string(s["logId"]),
        "date" => s["dateOfSleep"],
        "start" => s["startTime"],
        "end" => s["endTime"],
        "timeInBedMinutes" => in_bed,
        "timeAsleepMinutes" => asleep,
        "efficiency" => s["efficiency"],
        "isMainSleep" => s["isMainSleep"],
        "stageSummary" => if(map_size(stage_summary) > 0, do: stage_summary),
        "segments" => segments
      })
    end)
    |> Enum.sort_by(&(&1["start"] || ""))
  end

  def from_fitbit_heart_rate(raw, date) do
    entry = List.first(raw["activities-heart"] || []) || %{}
    val = entry["value"] || %{}

    zones =
      case val["heartRateZones"] do
        list when is_list(list) and list != [] ->
          Enum.map(list, fn z ->
            Shared.compact(%{
              "name" => z["name"] || "unknown",
              "minBpm" => z["min"],
              "maxBpm" => z["max"],
              "minutes" => z["minutes"] || 0,
              "caloriesOut" => z["caloriesOut"]
            })
          end)

        _ ->
          nil
      end

    Shared.compact(%{
      "date" => entry["dateTime"] || date,
      "restingHeartRate" => val["restingHeartRate"],
      "zones" => zones
    })
  end

  def from_fitbit_weight(raw) do
    (raw["weight"] || [])
    |> Enum.map(fn w ->
      date = w["date"] || ""
      time = w["time"] || "00:00:00"

      Shared.compact(%{
        "recordedAt" => "#{date}T#{time}Z",
        "weightKg" => w["weight"],
        "bodyFatPercent" => w["fat"],
        "bmi" => w["bmi"]
      })
    end)
    |> Enum.sort_by(& &1["recordedAt"])
  end

  @impl true
  def get_daily_activity(opts, user_id, date) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:api_base_url], "/")

    Shared.with_auth(
      opts,
      "Fitbit",
      @provider_name,
      user_id,
      "getDailyActivity",
      &do_refresh(opts, &1),
      fn conn ->
        with {:ok, raw} <-
               Shared.http_get(
                 opts,
                 "#{base}/user/-/activities/date/#{URI.encode_www_form(date)}.json",
                 Shared.field(conn, :accessToken),
                 [{"accept-language", "metric"}]
               ) do
          {:ok, from_fitbit_activity(raw, date)}
        end
      end
    )
  end

  @impl true
  def get_daily_sleep(opts, user_id, date) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:api_base_url], "/")

    Shared.with_auth(
      opts,
      "Fitbit",
      @provider_name,
      user_id,
      "getDailySleep",
      &do_refresh(opts, &1),
      fn conn ->
        with {:ok, raw} <-
               Shared.http_get(
                 opts,
                 "#{base}/user/-/sleep/date/#{URI.encode_www_form(date)}.json",
                 Shared.field(conn, :accessToken),
                 [{"accept-language", "metric"}]
               ) do
          {:ok, from_fitbit_sleep(raw)}
        end
      end
    )
  end

  @impl true
  def get_daily_heart_rate(opts, user_id, date) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:api_base_url], "/")

    Shared.with_auth(
      opts,
      "Fitbit",
      @provider_name,
      user_id,
      "getDailyHeartRate",
      &do_refresh(opts, &1),
      fn conn ->
        with {:ok, raw} <-
               Shared.http_get(
                 opts,
                 "#{base}/user/-/activities/heart/date/#{URI.encode_www_form(date)}/1d.json",
                 Shared.field(conn, :accessToken),
                 [{"accept-language", "metric"}]
               ) do
          {:ok, from_fitbit_heart_rate(raw, date)}
        end
      end
    )
  end

  @impl true
  def get_weight(opts, user_id, range) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:api_base_url], "/")
    start_d = Shared.field(range, :start)
    end_d = Shared.field(range, :end)

    Shared.with_auth(
      opts,
      "Fitbit",
      @provider_name,
      user_id,
      "getWeight",
      &do_refresh(opts, &1),
      fn conn ->
        with {:ok, raw} <-
               Shared.http_get(
                 opts,
                 "#{base}/user/-/body/log/weight/date/#{URI.encode_www_form(start_d)}/#{URI.encode_www_form(end_d)}.json",
                 Shared.field(conn, :accessToken),
                 [{"accept-language", "metric"}]
               ) do
          {:ok, from_fitbit_weight(raw)}
        end
      end
    )
  end
end

defmodule Molecule.Wearable.Oura do
  @moduledoc "Oura Ring v2 API + OAuth2 wearable provider."
  @behaviour Molecule.Wearable
  alias Molecule.Wearable.Shared

  @provider_name "oura"
  @default_api_base "https://api.ouraring.com/v2"
  @default_authorize_url "https://cloud.ouraring.com/oauth/authorize"
  @default_token_url "https://api.ouraring.com/oauth/token"
  @default_revoke_url "https://api.ouraring.com/oauth/revoke"
  @default_scopes ~w(daily heartrate personal session)

  def provider_name, do: @provider_name
  defdelegate base64url_encode(bin), to: Shared

  def create_provider(opts) do
    Shared.validate_common_options!(opts, "Oura")
    client_id = opts[:client_id] || System.get_env("OAUTH_OURA_CLIENT_ID")
    client_secret = opts[:client_secret] || System.get_env("OAUTH_OURA_CLIENT_SECRET")

    if client_id in [nil, ""] do
      raise ArgumentError, "Oura bond is missing OAUTH_OURA_CLIENT_ID (or clientId option)."
    end

    if client_secret in [nil, ""] do
      raise ArgumentError,
            "Oura bond is missing OAUTH_OURA_CLIENT_SECRET (or clientSecret option)."
    end

    opts
    |> Keyword.put(:client_id, client_id)
    |> Keyword.put(:client_secret, client_secret)
    |> Keyword.put_new(:api_base_url, @default_api_base)
    |> Keyword.put_new(:authorize_url, @default_authorize_url)
    |> Keyword.put_new(:token_url, @default_token_url)
    |> Keyword.put_new(:revoke_url, @default_revoke_url)
    |> Keyword.put_new(:scopes, @default_scopes)
  end

  def start_authorize(opts) do
    opts = create_provider(opts)
    state = Shared.base64url_encode(:crypto.strong_rand_bytes(16))

    query =
      URI.encode_query(%{
        "response_type" => "code",
        "client_id" => opts[:client_id],
        "redirect_uri" => opts[:redirect_uri],
        "scope" => Enum.join(opts[:scopes], " "),
        "state" => state
      })

    %{"url" => opts[:authorize_url] <> "?" <> query, "state" => state}
  end

  defp token_request(opts, scope, form_fields) do
    auth = "Basic " <> Base.encode64("#{opts[:client_id]}:#{opts[:client_secret]}")

    req_opts =
      [
        method: :post,
        url: opts[:token_url],
        headers: [{"authorization", auth}, {"accept", "application/json"}],
        form: form_fields,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        if body["access_token"] in [nil, ""] or body["refresh_token"] in [nil, ""] do
          raise RuntimeError, "Oura #{scope} failed: malformed token response"
        end

        body

      {:ok, %{status: status}} ->
        raise RuntimeError, "Oura #{scope} failed status=#{status}"

      {:error, _} ->
        raise RuntimeError, "Oura #{scope} failed"
    end
  end

  @impl true
  def connect(opts, user_id, code) do
    opts = create_provider(opts)

    body =
      token_request(opts, "connect",
        grant_type: "authorization_code",
        code: code,
        redirect_uri: opts[:redirect_uri]
      )

    now_ms = opts[:now_ms] || System.system_time(:millisecond)

    conn =
      Shared.compact(%{
        "userId" => user_id,
        "provider" => @provider_name,
        "providerAccountId" => "",
        "accessToken" => body["access_token"],
        "refreshToken" => body["refresh_token"],
        "expiresAt" =>
          if(is_number(body["expires_in"]), do: now_ms + trunc(body["expires_in"] * 1000))
      })

    opts[:credentials_store].write.(@provider_name, conn)
    conn
  end

  @impl true
  def refresh_connection(opts, user_id) do
    opts = create_provider(opts)
    conn = opts[:credentials_store].read.(user_id, @provider_name)

    unless conn do
      raise RuntimeError, "Oura connection not found for user '#{user_id}'"
    end

    new_conn = do_refresh(opts, conn)
    opts[:credentials_store].write.(@provider_name, new_conn)
    new_conn
  end

  defp do_refresh(opts, conn) do
    body =
      token_request(opts, "refreshConnection",
        grant_type: "refresh_token",
        refresh_token: Shared.field(conn, :refreshToken)
      )

    now_ms = opts[:now_ms] || System.system_time(:millisecond)

    Shared.compact(%{
      "userId" => Shared.field(conn, :userId),
      "provider" => @provider_name,
      "providerAccountId" => Shared.field(conn, :providerAccountId) || "",
      "accessToken" => body["access_token"],
      "refreshToken" => body["refresh_token"],
      "expiresAt" =>
        if(is_number(body["expires_in"]), do: now_ms + trunc(body["expires_in"] * 1000))
    })
  end

  @impl true
  def disconnect(opts, user_id) do
    opts = create_provider(opts)
    store = opts[:credentials_store]
    conn = store.read.(user_id, @provider_name)

    if conn do
      try do
        auth = "Basic " <> Base.encode64("#{opts[:client_id]}:#{opts[:client_secret]}")

        req_opts =
          [
            method: :post,
            url: opts[:revoke_url],
            headers: [{"authorization", auth}],
            form: [access_token: Shared.field(conn, :accessToken)],
            retry: false,
            redirect: false
          ]
          |> Keyword.merge(Keyword.take(opts, [:plug]))
          |> Molecule.Services.connection()

        Req.request(req_opts)
      rescue
        _ -> :ok
      end
    end

    store.remove.(user_id, @provider_name)
    :ok
  end

  def map_sleep_phase_digit("1"), do: "deep"
  def map_sleep_phase_digit("2"), do: "light"
  def map_sleep_phase_digit("3"), do: "rem"
  def map_sleep_phase_digit("4"), do: "awake"
  def map_sleep_phase_digit(_), do: "unknown"

  def decode_oura_hypnogram(phase_str, bedtime_start)
      when is_binary(phase_str) and phase_str != "" and is_binary(bedtime_start) do
    case DateTime.from_iso8601(bedtime_start) do
      {:ok, start_dt, _} ->
        start_unix = DateTime.to_unix(start_dt, :second)

        phase_str
        |> String.graphemes()
        |> Enum.with_index()
        |> Enum.reduce([], fn {digit, idx}, acc ->
          stage = map_sleep_phase_digit(digit)
          seg_end = iso_ms(start_unix + (idx + 1) * 300)

          case acc do
            [%{"stage" => ^stage, "durationSeconds" => dur} = prev | rest] ->
              [%{prev | "durationSeconds" => dur + 300, "end" => seg_end} | rest]

            _ ->
              seg_start = iso_ms(start_unix + idx * 300)

              [
                %{
                  "start" => seg_start,
                  "end" => seg_end,
                  "durationSeconds" => 300,
                  "stage" => stage
                }
                | acc
              ]
          end
        end)
        |> Enum.reverse()

      _ ->
        []
    end
  end

  def decode_oura_hypnogram(_, _), do: []

  defp iso_ms(unix_sec) do
    unix_sec
    |> DateTime.from_unix!(:second)
    |> then(fn dt -> %{dt | microsecond: {0, 3}} end)
    |> DateTime.to_iso8601()
  end

  def from_oura_activity(raw, date) do
    list = raw["data"] || []
    entry = Enum.find(list, &(&1["day"] == date)) || List.first(list) || %{}
    high = entry["high_activity_time"] || 0
    med = entry["medium_activity_time"] || 0
    low = entry["low_activity_time"] || 0

    %{
      "date" => entry["day"] || date,
      "steps" => entry["steps"] || 0,
      "distanceMeters" => entry["equivalent_walking_distance"] || 0,
      "caloriesOut" => entry["total_calories"] || 0,
      "activeMinutes" => round((high + med + low) / 60)
    }
  end

  def from_oura_sleep(raw) do
    (raw["data"] || [])
    |> Enum.map(fn s ->
      in_bed_sec = s["time_in_bed"] || s["total_sleep_duration"] || 0
      asleep_sec = s["total_sleep_duration"] || 0

      stage_summary =
        Shared.compact(%{
          "awake" => if(is_number(s["awake_time"]), do: round(s["awake_time"] / 60)),
          "light" =>
            if(is_number(s["light_sleep_duration"]), do: round(s["light_sleep_duration"] / 60)),
          "deep" =>
            if(is_number(s["deep_sleep_duration"]), do: round(s["deep_sleep_duration"] / 60)),
          "rem" => if(is_number(s["rem_sleep_duration"]), do: round(s["rem_sleep_duration"] / 60))
        })

      segments = decode_oura_hypnogram(s["sleep_phase_5_min"], s["bedtime_start"])

      Shared.compact(%{
        "id" => s["id"],
        "date" => s["day"],
        "start" => s["bedtime_start"],
        "end" => s["bedtime_end"],
        "timeInBedMinutes" => round(in_bed_sec / 60),
        "timeAsleepMinutes" => round(asleep_sec / 60),
        "efficiency" => s["efficiency"],
        "isMainSleep" => s["type"] == "long_sleep",
        "stageSummary" => if(map_size(stage_summary) > 0, do: stage_summary),
        "segments" => if(segments != [], do: segments)
      })
    end)
    |> Enum.sort_by(&(&1["start"] || ""))
  end

  def from_oura_heart_rate(raw, date) do
    bpms =
      (raw["data"] || [])
      |> Enum.map(& &1["bpm"])
      |> Enum.filter(&(is_number(&1) and &1 > 0))

    Shared.compact(%{
      "date" => date,
      "restingHeartRate" => if(bpms != [], do: Enum.min(bpms))
    })
  end

  @impl true
  def get_daily_activity(opts, user_id, date) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:api_base_url], "/")
    q = URI.encode_query(%{"start_date" => date, "end_date" => date})

    Shared.with_auth(
      opts,
      "Oura",
      @provider_name,
      user_id,
      "getDailyActivity",
      &do_refresh(opts, &1),
      fn conn ->
        with {:ok, raw} <-
               Shared.http_get(
                 opts,
                 "#{base}/usercollection/daily_activity?#{q}",
                 Shared.field(conn, :accessToken)
               ) do
          {:ok, from_oura_activity(raw, date)}
        end
      end
    )
  end

  @impl true
  def get_daily_sleep(opts, user_id, date) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:api_base_url], "/")
    q = URI.encode_query(%{"start_date" => date, "end_date" => date})

    Shared.with_auth(
      opts,
      "Oura",
      @provider_name,
      user_id,
      "getDailySleep",
      &do_refresh(opts, &1),
      fn conn ->
        with {:ok, raw} <-
               Shared.http_get(
                 opts,
                 "#{base}/usercollection/sleep?#{q}",
                 Shared.field(conn, :accessToken)
               ) do
          {:ok, from_oura_sleep(raw)}
        end
      end
    )
  end

  @impl true
  def get_daily_heart_rate(opts, user_id, date) do
    opts = create_provider(opts)
    base = String.trim_trailing(opts[:api_base_url], "/")

    q =
      URI.encode_query(%{
        "start_datetime" => "#{date}T00:00:00+00:00",
        "end_datetime" => "#{date}T23:59:59+00:00"
      })

    Shared.with_auth(
      opts,
      "Oura",
      @provider_name,
      user_id,
      "getDailyHeartRate",
      &do_refresh(opts, &1),
      fn conn ->
        with {:ok, raw} <-
               Shared.http_get(
                 opts,
                 "#{base}/usercollection/heartrate?#{q}",
                 Shared.field(conn, :accessToken)
               ) do
          {:ok, from_oura_heart_rate(raw, date)}
        end
      end
    )
  end

  @impl true
  def get_weight(_opts, _user_id, _range), do: []
end
