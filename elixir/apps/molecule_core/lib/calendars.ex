defmodule Molecule.Calendar.Shared do
  @moduledoc false

  def compute_free_slots(busy_blocks, window_start, window_end, duration_minutes) do
    with {:ok, start_ms} <- parse_iso_ms(window_start),
         {:ok, end_ms} <- parse_iso_ms(window_end),
         true <- end_ms > start_ms and is_number(duration_minutes) and duration_minutes > 0 do
      duration_ms = trunc(duration_minutes * 60_000)

      merged =
        (busy_blocks || [])
        |> Enum.flat_map(fn block ->
          with {:ok, bs} <- parse_iso_ms(field(block, :start)),
               {:ok, be} <- parse_iso_ms(field(block, :end)),
               true <- be > bs do
            cs = max(bs, start_ms)
            ce = min(be, end_ms)
            if ce > cs, do: [{cs, ce}], else: []
          else
            _ -> []
          end
        end)
        |> Enum.sort_by(&elem(&1, 0))
        |> Enum.reduce([], fn
          {s, e}, [] ->
            [{s, e}]

          {s, e}, [{ls, le} | rest] when s <= le ->
            [{ls, max(le, e)} | rest]

          {s, e}, acc ->
            [{s, e} | acc]
        end)
        |> Enum.reverse()

      {slots, cursor} =
        Enum.reduce(merged, {[], start_ms}, fn {bs, be}, {acc, cur} ->
          acc =
            if bs - cur >= duration_ms do
              [%{"start" => ms_to_iso(cur), "end" => ms_to_iso(bs)} | acc]
            else
              acc
            end

          {acc, max(cur, be)}
        end)

      slots =
        if end_ms - cursor >= duration_ms do
          [%{"start" => ms_to_iso(cursor), "end" => ms_to_iso(end_ms)} | slots]
        else
          slots
        end

      Enum.reverse(slots)
    else
      _ -> []
    end
  end

  def parse_iso_ms(s) when is_binary(s) do
    case DateTime.from_iso8601(s) do
      {:ok, dt, _} -> {:ok, DateTime.to_unix(dt, :millisecond)}
      _ -> :error
    end
  end

  def parse_iso_ms(_), do: :error

  def ms_to_iso(ms), do: DateTime.from_unix!(ms, :millisecond) |> DateTime.to_iso8601()

  def field(map, atom) when is_map(map) do
    case Map.fetch(map, atom) do
      {:ok, v} -> v
      :error -> Map.get(map, Atom.to_string(atom))
    end
  end

  def field(_, _), do: nil

  def compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  def with_auth(opts, creds, refresh_fn, call_fn) do
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    expires_at = field(creds, :expiresAt)
    proactive? = is_number(expires_at) and expires_at <= now_ms

    {active, refreshed?} =
      if proactive? do
        {refresh_fn.(creds), true}
      else
        {creds, false}
      end

    case call_fn.(active) do
      {:ok, data} ->
        if refreshed?,
          do: %{"data" => data, "credentials" => active},
          else: %{"data" => data}

      {:error, {:http, 401}} when not refreshed? ->
        new_creds = refresh_fn.(active)

        case call_fn.(new_creds) do
          {:ok, data} -> %{"data" => data, "credentials" => new_creds}
          {:error, err} -> raise_sanitized(err)
        end

      {:error, err} ->
        raise_sanitized(err)
    end
  end

  defp raise_sanitized({:sanitized, msg}), do: raise(RuntimeError, msg)
  defp raise_sanitized(msg) when is_binary(msg), do: raise(RuntimeError, msg)
  defp raise_sanitized(other), do: raise(RuntimeError, inspect(other))

  def http_json(opts, provider, scope, method, url, token, body \\ nil, params \\ []) do
    headers = [{"accept", "application/json"}, {"authorization", "Bearer #{token}"}]

    headers =
      if body != nil, do: [{"content-type", "application/json"} | headers], else: headers

    req_opts =
      [
        method: method,
        url: url,
        headers: headers,
        params: Enum.reject(params, fn {_, v} -> is_nil(v) end),
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn r -> if body != nil, do: Keyword.put(r, :json, body), else: r end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: res_body}} when status in 200..299 ->
        {:ok, res_body}

      {:ok, %{status: 401}} ->
        {:error, {:http, 401}}

      {:ok, %{status: status}} ->
        {:error, {:sanitized, "#{provider} #{scope} failed status=#{status}"}}

      {:error, _} ->
        {:error, {:sanitized, "#{provider} #{scope} failed"}}
    end
  end
end

defmodule Molecule.Calendar.Google do
  @behaviour Molecule.Calendar
  alias Molecule.Calendar.Shared

  @default_base "https://www.googleapis.com/calendar/v3"
  @default_token_url "https://oauth2.googleapis.com/token"

  defdelegate compute_free_slots(busy, ws, we, mins), to: Shared

  defp base_url(opts), do: String.trim_trailing(opts[:api_base_url] || @default_base, "/")

  defp refresh(opts, creds) do
    client_id = opts[:client_id] || System.get_env("OAUTH_GOOGLE_CLIENT_ID")
    client_secret = opts[:client_secret] || System.get_env("OAUTH_GOOGLE_CLIENT_SECRET")

    if client_id in [nil, ""] do
      raise RuntimeError,
            "Google Calendar bond is missing OAUTH_GOOGLE_CLIENT_ID (or clientId option)."
    end

    if client_secret in [nil, ""] do
      raise RuntimeError,
            "Google Calendar bond is missing OAUTH_GOOGLE_CLIENT_SECRET (or clientSecret option)."
    end

    refresh_token = Shared.field(creds, :refreshToken)
    token_url = opts[:token_url] || @default_token_url

    req_opts =
      [
        method: :post,
        url: token_url,
        headers: [{"accept", "application/json"}],
        json: %{
          "client_id" => client_id,
          "client_secret" => client_secret,
          "refresh_token" => refresh_token,
          "grant_type" => "refresh_token"
        },
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        access = body["access_token"]

        if access in [nil, ""] do
          raise RuntimeError,
                "Google Calendar token refresh failed: empty access_token in response"
        end

        now_ms = opts[:now_ms] || System.system_time(:millisecond)

        Shared.compact(%{
          "accessToken" => access,
          "refreshToken" => refresh_token,
          "expiresAt" =>
            if(is_number(body["expires_in"]), do: now_ms + trunc(body["expires_in"] * 1000))
        })

      {:ok, %{status: status}} ->
        raise RuntimeError, "Google Calendar token refresh failed status=#{status}"

      {:error, _} ->
        raise RuntimeError, "Google Calendar token refresh failed"
    end
  end

  @impl true
  def list_calendars(opts, creds) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Google Calendar",
               "listCalendars",
               :get,
               "#{base_url(opts)}/users/me/calendarList",
               Shared.field(c, :accessToken)
             ) do
        items =
          for item <- (is_map(data) && data["items"]) || [] do
            Shared.compact(%{
              "id" => item["id"],
              "summary" => item["summary"],
              "description" => item["description"],
              "timeZone" => item["timeZone"],
              "primary" => item["primary"],
              "accessRole" => item["accessRole"]
            })
          end

        {:ok, items}
      end
    end)
  end

  @impl true
  def list_events(opts, creds, cal_id, options) do
    params = [
      timeMin: Shared.field(options, :timeMin),
      timeMax: Shared.field(options, :timeMax),
      singleEvents: if(Shared.field(options, :singleEvents) == false, do: "false", else: "true"),
      orderBy: Shared.field(options, :orderBy) || "startTime",
      maxResults: Shared.field(options, :maxResults)
    ]

    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Google Calendar",
               "listEvents",
               :get,
               "#{base_url(opts)}/calendars/#{URI.encode_www_form(cal_id)}/events",
               Shared.field(c, :accessToken),
               nil,
               params
             ) do
        {:ok, Enum.map((is_map(data) && data["items"]) || [], &from_google_event/1)}
      end
    end)
  end

  @impl true
  def create_event(opts, creds, cal_id, event) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Google Calendar",
               "createEvent",
               :post,
               "#{base_url(opts)}/calendars/#{URI.encode_www_form(cal_id)}/events",
               Shared.field(c, :accessToken),
               to_google_event(event)
             ) do
        {:ok, from_google_event(data)}
      end
    end)
  end

  @impl true
  def update_event(opts, creds, cal_id, event_id, updates) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Google Calendar",
               "updateEvent",
               :patch,
               "#{base_url(opts)}/calendars/#{URI.encode_www_form(cal_id)}/events/#{URI.encode_www_form(event_id)}",
               Shared.field(c, :accessToken),
               to_google_event(updates)
             ) do
        {:ok, from_google_event(data)}
      end
    end)
  end

  @impl true
  def delete_event(opts, creds, cal_id, event_id) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, _} <-
             Shared.http_json(
               opts,
               "Google Calendar",
               "deleteEvent",
               :delete,
               "#{base_url(opts)}/calendars/#{URI.encode_www_form(cal_id)}/events/#{URI.encode_www_form(event_id)}",
               Shared.field(c, :accessToken)
             ) do
        {:ok, nil}
      end
    end)
  end

  @impl true
  def find_free_slots(opts, creds, cal_ids, options) do
    time_min = Shared.field(options, :timeMin)
    time_max = Shared.field(options, :timeMax)
    duration = Shared.field(options, :durationMinutes)

    body =
      Shared.compact(%{
        "timeMin" => time_min,
        "timeMax" => time_max,
        "timeZone" => Shared.field(options, :timeZone),
        "items" => Enum.map(cal_ids, &%{"id" => &1})
      })

    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Google Calendar",
               "findFreeSlots",
               :post,
               "#{base_url(opts)}/freeBusy",
               Shared.field(c, :accessToken),
               body
             ) do
        calendars = (is_map(data) && data["calendars"]) || %{}

        busy =
          for cid <- cal_ids,
              entry <- get_in(calendars, [cid, "busy"]) || [] do
            %{"start" => entry["start"], "end" => entry["end"], "calendarId" => cid}
          end

        free_slots = Shared.compute_free_slots(busy, time_min, time_max, duration)
        {:ok, %{"busy" => busy, "freeSlots" => free_slots}}
      end
    end)
  end

  defp from_google_event(raw) do
    start_obj = raw["start"] || %{}
    end_obj = raw["end"] || %{}

    all_day =
      is_binary(start_obj["date"]) and start_obj["date"] != "" and is_nil(start_obj["dateTime"])

    attendees =
      case raw["attendees"] do
        list when is_list(list) ->
          for a <- list, is_binary(a["email"]) and a["email"] != "" do
            Shared.compact(%{
              "email" => a["email"],
              "displayName" => a["displayName"],
              "optional" => a["optional"],
              "responseStatus" => a["responseStatus"]
            })
          end

        _ ->
          nil
      end

    Shared.compact(%{
      "id" => raw["id"],
      "summary" => raw["summary"] || "",
      "description" => raw["description"],
      "location" => raw["location"],
      "start" => start_obj["dateTime"] || start_obj["date"] || "",
      "end" => end_obj["dateTime"] || end_obj["date"] || "",
      "allDay" => all_day,
      "timeZone" => start_obj["timeZone"] || end_obj["timeZone"],
      "attendees" => attendees,
      "status" => raw["status"],
      "htmlLink" => raw["htmlLink"],
      "hangoutLink" => raw["hangoutLink"],
      "metadata" => raw
    })
  end

  defp to_google_event(event) do
    all_day = Shared.field(event, :allDay) == true
    tz = Shared.field(event, :timeZone)
    start_val = Shared.field(event, :start)
    end_val = Shared.field(event, :end)

    start_obj =
      cond do
        is_nil(start_val) -> nil
        all_day -> %{"date" => start_val}
        true -> Shared.compact(%{"dateTime" => start_val, "timeZone" => tz})
      end

    end_obj =
      cond do
        is_nil(end_val) -> nil
        all_day -> %{"date" => end_val}
        true -> Shared.compact(%{"dateTime" => end_val, "timeZone" => tz})
      end

    attendees =
      case Shared.field(event, :attendees) do
        list when is_list(list) ->
          Enum.map(list, fn a ->
            Shared.compact(%{
              "email" => Shared.field(a, :email),
              "displayName" => Shared.field(a, :displayName),
              "optional" => Shared.field(a, :optional),
              "responseStatus" => Shared.field(a, :responseStatus)
            })
          end)

        _ ->
          nil
      end

    Shared.compact(%{
      "summary" => Shared.field(event, :summary),
      "description" => Shared.field(event, :description),
      "location" => Shared.field(event, :location),
      "start" => start_obj,
      "end" => end_obj,
      "attendees" => attendees,
      "status" => Shared.field(event, :status)
    })
  end
end

defmodule Molecule.Calendar.Microsoft do
  @behaviour Molecule.Calendar
  alias Molecule.Calendar.Shared

  @default_base "https://graph.microsoft.com/v1.0"
  @default_token_url "https://login.microsoftonline.com/common/oauth2/v2.0/token"
  @default_scope "https://graph.microsoft.com/.default offline_access"

  defdelegate compute_free_slots(busy, ws, we, mins), to: Shared

  defp base_url(opts), do: String.trim_trailing(opts[:api_base_url] || @default_base, "/")

  defp refresh(opts, creds) do
    client_id = opts[:client_id] || System.get_env("OAUTH_MICROSOFT_CLIENT_ID")
    client_secret = opts[:client_secret] || System.get_env("OAUTH_MICROSOFT_CLIENT_SECRET")

    if client_id in [nil, ""] do
      raise RuntimeError,
            "Microsoft Calendar bond is missing OAUTH_MICROSOFT_CLIENT_ID (or clientId option)."
    end

    if client_secret in [nil, ""] do
      raise RuntimeError,
            "Microsoft Calendar bond is missing OAUTH_MICROSOFT_CLIENT_SECRET (or clientSecret option)."
    end

    refresh_token = Shared.field(creds, :refreshToken)
    token_url = opts[:token_url] || @default_token_url

    req_opts =
      [
        method: :post,
        url: token_url,
        headers: [{"accept", "application/json"}],
        form: [
          client_id: client_id,
          client_secret: client_secret,
          refresh_token: refresh_token,
          grant_type: "refresh_token",
          scope: opts[:scope] || @default_scope
        ],
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: body}} when status in 200..299 and is_map(body) ->
        access = body["access_token"]

        if access in [nil, ""] do
          raise RuntimeError,
                "Microsoft Calendar token refresh failed: empty access_token in response"
        end

        now_ms = opts[:now_ms] || System.system_time(:millisecond)

        Shared.compact(%{
          "accessToken" => access,
          "refreshToken" => body["refresh_token"] || refresh_token,
          "expiresAt" =>
            if(is_number(body["expires_in"]), do: now_ms + trunc(body["expires_in"] * 1000))
        })

      {:ok, %{status: status}} ->
        raise RuntimeError, "Microsoft Calendar token refresh failed status=#{status}"

      {:error, _} ->
        raise RuntimeError, "Microsoft Calendar token refresh failed"
    end
  end

  @impl true
  def list_calendars(opts, creds) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Microsoft Calendar",
               "listCalendars",
               :get,
               "#{base_url(opts)}/me/calendars",
               Shared.field(c, :accessToken)
             ) do
        items =
          for item <- (is_map(data) && data["value"]) || [] do
            Shared.compact(%{
              "id" => item["id"],
              "summary" => item["name"] || "",
              "description" => item["description"],
              "primary" => item["isDefaultCalendar"],
              "accessRole" => if(item["canEdit"], do: "writer", else: "reader")
            })
          end

        {:ok, items}
      end
    end)
  end

  @impl true
  def list_events(opts, creds, cal_id, options) do
    order =
      if Shared.field(options, :orderBy) == "updated",
        do: "lastModifiedDateTime",
        else: "start/dateTime"

    params = [
      {"startDateTime", Shared.field(options, :timeMin)},
      {"endDateTime", Shared.field(options, :timeMax)},
      {"$top", Shared.field(options, :maxResults)},
      {"$orderby", order}
    ]

    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Microsoft Calendar",
               "listEvents",
               :get,
               "#{base_url(opts)}/me/calendars/#{URI.encode_www_form(cal_id)}/calendarView",
               Shared.field(c, :accessToken),
               nil,
               params
             ) do
        {:ok, Enum.map((is_map(data) && data["value"]) || [], &from_graph_event/1)}
      end
    end)
  end

  @impl true
  def create_event(opts, creds, cal_id, event) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Microsoft Calendar",
               "createEvent",
               :post,
               "#{base_url(opts)}/me/calendars/#{URI.encode_www_form(cal_id)}/events",
               Shared.field(c, :accessToken),
               to_graph_event(event)
             ) do
        {:ok, from_graph_event(data)}
      end
    end)
  end

  @impl true
  def update_event(opts, creds, cal_id, event_id, updates) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Microsoft Calendar",
               "updateEvent",
               :patch,
               "#{base_url(opts)}/me/calendars/#{URI.encode_www_form(cal_id)}/events/#{URI.encode_www_form(event_id)}",
               Shared.field(c, :accessToken),
               to_graph_event(updates)
             ) do
        {:ok, from_graph_event(data)}
      end
    end)
  end

  @impl true
  def delete_event(opts, creds, cal_id, event_id) do
    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, _} <-
             Shared.http_json(
               opts,
               "Microsoft Calendar",
               "deleteEvent",
               :delete,
               "#{base_url(opts)}/me/calendars/#{URI.encode_www_form(cal_id)}/events/#{URI.encode_www_form(event_id)}",
               Shared.field(c, :accessToken)
             ) do
        {:ok, nil}
      end
    end)
  end

  @impl true
  def find_free_slots(opts, creds, cal_ids, options) do
    time_min = Shared.field(options, :timeMin)
    time_max = Shared.field(options, :timeMax)
    tz = Shared.field(options, :timeZone) || "UTC"
    duration = Shared.field(options, :durationMinutes)

    body = %{
      "schedules" => cal_ids,
      "startTime" => %{"dateTime" => time_min, "timeZone" => tz},
      "endTime" => %{"dateTime" => time_max, "timeZone" => tz},
      "availabilityViewInterval" => 30
    }

    Shared.with_auth(opts, creds, &refresh(opts, &1), fn c ->
      with {:ok, data} <-
             Shared.http_json(
               opts,
               "Microsoft Calendar",
               "findFreeSlots",
               :post,
               "#{base_url(opts)}/me/calendar/getSchedule",
               Shared.field(c, :accessToken),
               body
             ) do
        entries = (is_map(data) && data["value"]) || []

        busy =
          cal_ids
          |> Enum.with_index()
          |> Enum.flat_map(fn {cid, idx} ->
            entry = Enum.find(entries, &(&1["scheduleId"] == cid)) || Enum.at(entries, idx) || %{}

            for item <- entry["scheduleItems"] || [], item["status"] != "free" do
              %{
                "start" => from_graph_dt(item["start"]),
                "end" => from_graph_dt(item["end"]),
                "calendarId" => cid
              }
            end
          end)

        free_slots = Shared.compute_free_slots(busy, time_min, time_max, duration)
        {:ok, %{"busy" => busy, "freeSlots" => free_slots}}
      end
    end)
  end

  defp from_graph_dt(%{"dateTime" => dt, "timeZone" => tz}) when is_binary(dt) do
    if tz == "UTC" and not Regex.match?(~r/(Z|[+-]\d{2}:?\d{2})$/, dt), do: dt <> "Z", else: dt
  end

  defp from_graph_dt(%{"dateTime" => dt}) when is_binary(dt), do: dt
  defp from_graph_dt(_), do: ""

  defp from_graph_event(raw) do
    all_day = raw["isAllDay"] == true
    raw_start = from_graph_dt(raw["start"])
    raw_end = from_graph_dt(raw["end"])

    start_s =
      if all_day and byte_size(raw_start) >= 10,
        do: binary_part(raw_start, 0, 10),
        else: raw_start

    end_s =
      if all_day and byte_size(raw_end) >= 10, do: binary_part(raw_end, 0, 10), else: raw_end

    attendees =
      case raw["attendees"] do
        list when is_list(list) ->
          for a <- list,
              email = get_in(a, ["emailAddress", "address"]),
              is_binary(email) and email != "" do
            resp = get_in(a, ["status", "response"])

            Shared.compact(%{
              "email" => email,
              "displayName" => get_in(a, ["emailAddress", "name"]),
              "optional" => if(a["type"] == "optional", do: true),
              "responseStatus" => if(resp not in [nil, ""], do: resp)
            })
          end

        _ ->
          nil
      end

    status =
      case raw["showAs"] do
        s when s in ["free", "workingElsewhere", "tentative"] -> "tentative"
        s when s in ["busy", "oof"] -> "confirmed"
        _ -> nil
      end

    Shared.compact(%{
      "id" => raw["id"],
      "summary" => raw["subject"] || "",
      "description" => get_in(raw, ["body", "content"]) || raw["bodyPreview"],
      "location" => get_in(raw, ["location", "displayName"]),
      "start" => start_s,
      "end" => end_s,
      "allDay" => all_day,
      "timeZone" => get_in(raw, ["start", "timeZone"]) || get_in(raw, ["end", "timeZone"]),
      "attendees" => attendees,
      "status" => status,
      "htmlLink" => raw["webLink"],
      "hangoutLink" => get_in(raw, ["onlineMeeting", "joinUrl"]) || raw["onlineMeetingUrl"],
      "metadata" => raw
    })
  end

  defp to_graph_event(event) do
    all_day = Shared.field(event, :allDay)
    tz = if all_day == true, do: "UTC", else: Shared.field(event, :timeZone) || "UTC"
    start_val = Shared.field(event, :start)
    end_val = Shared.field(event, :end)
    desc = Shared.field(event, :description)
    loc = Shared.field(event, :location)

    attendees =
      case Shared.field(event, :attendees) do
        list when is_list(list) ->
          Enum.map(list, fn a ->
            %{
              "type" => if(Shared.field(a, :optional), do: "optional", else: "required"),
              "emailAddress" =>
                Shared.compact(%{
                  "address" => Shared.field(a, :email),
                  "name" => Shared.field(a, :displayName)
                })
            }
          end)

        _ ->
          nil
      end

    Shared.compact(%{
      "subject" => Shared.field(event, :summary),
      "body" => if(desc != nil, do: %{"contentType" => "text", "content" => desc}),
      "location" => if(loc != nil, do: %{"displayName" => loc}),
      "start" => if(start_val != nil, do: %{"dateTime" => start_val, "timeZone" => tz}),
      "end" => if(end_val != nil, do: %{"dateTime" => end_val, "timeZone" => tz}),
      "isAllDay" => all_day,
      "attendees" => attendees
    })
  end
end
