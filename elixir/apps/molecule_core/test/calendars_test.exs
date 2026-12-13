defmodule Molecule.CalendarsTest do
  use ExUnit.Case, async: true
  alias Molecule.Calendar.{Google, Microsoft}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/calendars.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published Google Calendar CRUD, 401 token refresh and free-slot computation", %{ref: ref} do
    assert Google.compute_free_slots(
             [
               %{start: "2026-05-01T09:30:00Z", end: "2026-05-01T10:30:00Z"},
               %{start: "2026-05-01T10:15:00Z", end: "2026-05-01T11:00:00Z"},
               %{start: "2026-05-01T11:15:00Z", end: "2026-05-01T12:00:00Z"}
             ],
             "2026-05-01T09:00:00Z",
             "2026-05-01T13:00:00Z",
             30
           ) == ref["slots"]

    g_ref = ref["google"]

    responses = [
      {200,
       %{
         "items" => [
           %{
             "id" => "primary",
             "summary" => "Main",
             "timeZone" => "UTC",
             "primary" => true,
             "accessRole" => "owner"
           }
         ]
       }},
      {401, %{}},
      {200, %{"access_token" => "tok2", "expires_in" => 3600}},
      {200,
       %{
         "items" => [
           %{
             "id" => "e1",
             "summary" => "Standup",
             "start" => %{"dateTime" => "2026-05-01T10:00:00Z", "timeZone" => "UTC"},
             "end" => %{"dateTime" => "2026-05-01T10:30:00Z", "timeZone" => "UTC"},
             "attendees" => [
               %{
                 "email" => "a@x.test",
                 "displayName" => "Ada",
                 "optional" => true,
                 "responseStatus" => "accepted"
               }
             ],
             "status" => "confirmed"
           }
         ]
       }},
      {200,
       %{
         "id" => "e2",
         "summary" => "Holiday",
         "start" => %{"date" => "2026-05-05"},
         "end" => %{"date" => "2026-05-06"}
       }},
      {200,
       %{
         "calendars" => %{
           "primary" => %{
             "busy" => [%{"start" => "2026-05-01T10:00:00Z", "end" => "2026-05-01T11:00:00Z"}]
           }
         }
       }}
    ]

    agent =
      start_supervised!({Agent, fn -> Enum.zip(responses, g_ref["calls"]) end}, id: :g_agent)

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      {{status, body}, expected_call} = Agent.get_and_update(agent, fn [h | t] -> {h, t} end)
      assert conn.method == expected_call["method"]
      assert Plug.Conn.request_url(conn) == expected_call["url"]

      if expected_call["body"] do
        assert Jason.decode!(raw) == Jason.decode!(expected_call["body"])
      end

      conn |> Plug.Conn.put_status(status) |> Req.Test.json(body)
    end

    creds = %{
      "accessToken" => "tok1",
      "refreshToken" => "ref1",
      "expiresAt" => System.system_time(:millisecond) + 600_000
    }

    opts = [
      client_id: "gid",
      client_secret: "gsec",
      api_base_url: "https://gcal.test",
      token_url: "https://gtok.test/token",
      plug: plug
    ]

    assert Google.list_calendars(opts, creds) == g_ref["cals"]

    ev =
      Google.list_events(opts, creds, "primary", %{
        timeMin: "2026-05-01T00:00:00Z",
        timeMax: "2026-05-02T00:00:00Z",
        maxResults: 10
      })

    assert ev["data"] == g_ref["events"]["data"]
    assert ev["credentials"]["accessToken"] == "tok2"
    assert ev["credentials"]["refreshToken"] == "ref1"

    assert Google.create_event(opts, creds, "primary", %{
             summary: "Holiday",
             start: "2026-05-05",
             end: "2026-05-06",
             allDay: true
           }) ==
             g_ref["created"]

    assert Google.find_free_slots(opts, creds, ["primary"], %{
             timeMin: "2026-05-01T09:00:00Z",
             timeMax: "2026-05-01T12:00:00Z",
             durationMinutes: 60
           }) == g_ref["free"]

    assert Agent.get(agent, & &1) == []
  end

  test "published Microsoft Graph Calendar CRUD, schedule lookup and free-slot computation", %{
    ref: ref
  } do
    m_ref = ref["microsoft"]

    responses = [
      {200,
       %{
         "value" => [
           %{"id" => "cal1", "name" => "Work", "isDefaultCalendar" => true, "canEdit" => true}
         ]
       }},
      {200,
       %{
         "value" => [
           %{
             "id" => "me1",
             "subject" => "Sync",
             "body" => %{"content" => "Notes"},
             "location" => %{"displayName" => "Room 1"},
             "start" => %{"dateTime" => "2026-05-01T10:00:00", "timeZone" => "UTC"},
             "end" => %{"dateTime" => "2026-05-01T10:30:00", "timeZone" => "UTC"},
             "isAllDay" => false,
             "showAs" => "busy",
             "attendees" => [
               %{
                 "type" => "optional",
                 "emailAddress" => %{"address" => "b@x.test", "name" => "Bob"},
                 "status" => %{"response" => "accepted"}
               }
             ]
           }
         ]
       }},
      {200,
       %{
         "value" => [
           %{
             "scheduleId" => "cal1",
             "scheduleItems" => [
               %{
                 "status" => "free",
                 "start" => %{"dateTime" => "2026-05-01T09:00:00", "timeZone" => "UTC"},
                 "end" => %{"dateTime" => "2026-05-01T09:30:00", "timeZone" => "UTC"}
               },
               %{
                 "status" => "busy",
                 "start" => %{"dateTime" => "2026-05-01T10:00:00", "timeZone" => "UTC"},
                 "end" => %{"dateTime" => "2026-05-01T11:00:00", "timeZone" => "UTC"}
               }
             ]
           }
         ]
       }}
    ]

    agent =
      start_supervised!({Agent, fn -> Enum.zip(responses, m_ref["calls"]) end}, id: :m_agent)

    plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      {{status, body}, expected_call} = Agent.get_and_update(agent, fn [h | t] -> {h, t} end)
      assert conn.method == expected_call["method"]
      assert URI.parse(Plug.Conn.request_url(conn)).path == URI.parse(expected_call["url"]).path

      assert URI.decode_query(conn.query_string) ==
               URI.decode_query(URI.parse(expected_call["url"]).query || "")

      if expected_call["body"] do
        assert Jason.decode!(raw) == Jason.decode!(expected_call["body"])
      end

      conn |> Plug.Conn.put_status(status) |> Req.Test.json(body)
    end

    creds = %{
      "accessToken" => "tok1",
      "refreshToken" => "ref1",
      "expiresAt" => System.system_time(:millisecond) + 600_000
    }

    opts = [
      client_id: "mid",
      client_secret: "msec",
      api_base_url: "https://mcal.test",
      token_url: "https://mtok.test/token",
      plug: plug
    ]

    assert Microsoft.list_calendars(opts, creds) == m_ref["cals"]

    assert Microsoft.list_events(opts, creds, "cal1", %{
             timeMin: "2026-05-01T00:00:00Z",
             timeMax: "2026-05-02T00:00:00Z",
             orderBy: "updated"
           }) == m_ref["events"]

    assert Microsoft.find_free_slots(opts, creds, ["cal1"], %{
             timeMin: "2026-05-01T09:00:00Z",
             timeMax: "2026-05-01T12:00:00Z",
             durationMinutes: 60
           }) == m_ref["free"]

    assert Agent.get(agent, & &1) == []
  end
end
