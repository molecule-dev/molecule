defmodule Molecule.TravelShippingVideoWearableMiscTest do
  use ExUnit.Case, async: true

  alias Molecule.Flights.Amadeus, as: FlightsAmadeus
  alias Molecule.Hotels.Amadeus, as: HotelsAmadeus
  alias Molecule.Travel.Amadeus, as: TravelAmadeus
  alias Molecule.Shipping.{EasyPost, Shippo}
  alias Molecule.VideoMeetings.Zoom
  alias Molecule.VideoRooms.{DailyCo, LiveKit}
  alias Molecule.Wearable.{Fitbit, Oura}
  alias Molecule.ErrorTracking.Sentry
  alias Molecule.Esign.HelloSign
  alias Molecule.HTTP.Relay
  alias Molecule.Kyc.StripeIdentity

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/wave_c_part3.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published Amadeus flights, hotels and travel search/pricing parity", %{ref: ref} do
    am = ref["amadeus"]
    raw_flight = am["rawFlightOffer"]
    Molecule.Amadeus.Shared.clear_token_cache()
    FlightsAmadeus.clear_offer_cache()

    fl_plug = fn conn ->
      body =
        cond do
          String.contains?(conn.request_path, "/oauth2/token") ->
            %{"access_token" => "am-tok", "expires_in" => 1800}

          String.contains?(conn.request_path, "/flight-offers/pricing") ->
            %{"data" => %{"flightOffers" => [raw_flight]}}

          true ->
            %{"data" => [raw_flight]}
        end

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(body))
    end

    fl_opts = [client_id: "cid", client_secret: "csec", plug: fl_plug, instance_key: :fl_test]

    list =
      FlightsAmadeus.search_flights(fl_opts, %{
        origin: "SFO",
        destination: "JFK",
        departureDate: "2026-06-01"
      })

    detail = FlightsAmadeus.get_offer(fl_opts, "1")
    assert list == am["flights"]["list"]
    assert detail == am["flights"]["detail"]

    ho_plug = fn conn ->
      body =
        cond do
          String.contains?(conn.request_path, "/oauth2/token") ->
            %{"access_token" => "am-tok", "expires_in" => 1800}

          String.contains?(conn.request_path, "/hotels/by-city") ->
            %{
              "data" => [
                %{
                  "hotelId" => "H1",
                  "name" => "Grand Hotel",
                  "iataCode" => "NYC",
                  "rating" => "5",
                  "geoCode" => %{"latitude" => 40.75, "longitude" => -73.98},
                  "address" => %{
                    "countryCode" => "US",
                    "cityName" => "New York",
                    "lines" => ["1 Main St"],
                    "postalCode" => "10001"
                  }
                }
              ]
            }

          true ->
            %{
              "data" => [
                %{
                  "hotel" => %{"hotelId" => "H1", "name" => "Grand Hotel"},
                  "offers" => [
                    %{
                      "id" => "O1",
                      "checkInDate" => "2026-06-01",
                      "checkOutDate" => "2026-06-03",
                      "price" => %{"total" => "550.00", "currency" => "USD"},
                      "guests" => %{"adults" => 2},
                      "room" => %{"description" => %{"text" => "King Suite"}},
                      "policies" => %{"cancellations" => []}
                    }
                  ]
                }
              ]
            }
        end

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(body))
    end

    ho_opts = [client_id: "cid", client_secret: "csec", plug: ho_plug, instance_key: :ho_test]

    ho_search =
      HotelsAmadeus.search_hotels(ho_opts, %{
        cityCode: "NYC",
        checkInDate: "2026-06-01",
        checkOutDate: "2026-06-03",
        adults: 2
      })

    ho_offers =
      HotelsAmadeus.get_hotel_offers(ho_opts, "H1", %{
        checkInDate: "2026-06-01",
        checkOutDate: "2026-06-03",
        adults: 2
      })

    assert ho_search == am["hotels"]["search"]
    assert ho_offers == am["hotels"]["offers"]

    tr_plug = fn conn ->
      body =
        cond do
          String.contains?(conn.request_path, "/oauth2/token") ->
            %{"access_token" => "am-tok", "expires_in" => 1800}

          String.contains?(conn.request_path, "/flight-offers") ->
            %{"data" => [raw_flight]}

          String.contains?(conn.request_path, "/locations/cities") ->
            %{"data" => [%{"geoCode" => %{"latitude" => 40.75, "longitude" => -73.98}}]}

          String.contains?(conn.request_path, "/shopping/activities") ->
            %{
              "data" => [
                %{
                  "id" => "A1",
                  "name" => "City Tour",
                  "shortDescription" => "Walk tour",
                  "price" => %{"amount" => "45.00", "currencyCode" => "USD"},
                  "geoCode" => %{"latitude" => 40.75, "longitude" => -73.98},
                  "pictures" => ["https://img.test/tour.jpg"],
                  "bookingLink" => "https://book.test/a1",
                  "minimumDuration" => "PT2H"
                }
              ]
            }

          true ->
            %{"data" => []}
        end

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(body))
    end

    tr_opts = [client_id: "cid", client_secret: "csec", plug: tr_plug, instance_key: :tr_test]

    tr =
      TravelAmadeus.search_trip_options(tr_opts, %{
        origin: "SFO",
        destination: "JFK",
        departureDate: "2026-06-01",
        includeHotels: false,
        includeActivities: true
      })

    assert tr == am["travel"]
    assert TravelAmadeus.search_cars(tr_opts, %{}) == []
  end

  test "published EasyPost and Shippo carrier lists, unit conversion and shipment quoting", %{
    ref: ref
  } do
    sh = ref["shipping"]
    assert EasyPost.list_supported_carriers() == sh["epCarriers"]
    assert Shippo.list_supported_carriers() == sh["shCarriers"]

    ep_plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      assert Jason.decode!(raw) == sh["epReqBody"]

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(
        200,
        Jason.encode!(%{
          "id" => "shp_1",
          "rates" => [
            %{
              "id" => "rate_1",
              "carrier" => "USPS",
              "service" => "Priority",
              "rate" => "9.50",
              "currency" => "USD",
              "delivery_days" => 2
            }
          ]
        })
      )
    end

    assert EasyPost.create_shipment(
             [api_key: "EZTK_test123", plug: ep_plug],
             sh["epShipmentInput"]
           ) == sh["epResult"]

    sh_plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      assert Jason.decode!(raw) == sh["shReqBody"]

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(
        200,
        Jason.encode!(%{
          "object_id" => "sh_1",
          "rates" => [
            %{
              "object_id" => "r_sh_1",
              "provider" => "UPS",
              "servicelevel" => %{"name" => "Ground"},
              "amount" => "12.25",
              "currency" => "USD",
              "estimated_days" => 3
            }
          ]
        })
      )
    end

    assert Shippo.create_shipment(
             [api_key: "shippo_test_123", plug: sh_plug],
             sh["epShipmentInput"]
           ) == sh["shResult"]
  end

  test "published Zoom meetings, Daily.co rooms and LiveKit rooms/JWT tokens", %{ref: ref} do
    v = ref["video"]

    zoom_plug = fn conn ->
      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(
        201,
        Jason.encode!(%{
          "id" => 987_654_321,
          "topic" => "Sprint Planning",
          "type" => 2,
          "join_url" => "https://zoom.us/j/987654321",
          "start_url" => "https://zoom.us/s/987654321",
          "start_time" => "2026-06-01T10:00:00Z",
          "duration" => 45,
          "timezone" => "UTC",
          "settings" => %{"waiting_room" => true, "mute_upon_entry" => true}
        })
      )
    end

    zm =
      Zoom.create_meeting(
        [access_token: fn -> "zoom-tok" end, plug: zoom_plug],
        %{
          topic: "Sprint Planning",
          startTime: "2026-06-01T10:00:00Z",
          durationMinutes: 45,
          timezone: "UTC",
          settings: %{waitingRoom: true, muteUponEntry: true}
        }
      )

    assert zm == v["zoomMeeting"]

    daily_plug = fn conn ->
      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(
        200,
        Jason.encode!(%{
          "id" => "dr-1",
          "name" => "standup",
          "url" => "https://org.daily.co/standup",
          "privacy" => "private",
          "config" => %{"max_participants" => 10, "enable_recording" => "cloud"}
        })
      )
    end

    dr =
      DailyCo.create_room(
        [api_key: "daily-key", plug: daily_plug],
        %{name: "standup", privacy: "private", maxParticipants: 10, recording: true}
      )

    assert dr == v["dailyRoom"]

    lk_opts = [
      host: "wss://lk.example.test",
      api_key: "lk-key",
      api_secret: "lk-secret-12345678901234567890123456789012"
    ]

    tok = LiveKit.create_meeting_token(lk_opts, "room-a", %{userName: "alice", isOwner: true})
    assert length(String.split(tok, ".")) == v["lkTokenParts"]

    assert_raise ArgumentError, ~r/does not support public/, fn ->
      LiveKit.create_room(lk_opts, %{privacy: "public"})
    end
  end

  test "published Fitbit and Oura wearable normalizers and hypnogram decoding", %{ref: ref} do
    w = ref["wearable"]

    assert Fitbit.from_fitbit_activity(
             %{
               "summary" => %{
                 "steps" => 8500,
                 "caloriesOut" => 2200,
                 "distances" => [%{"activity" => "total", "distance" => 6.4}],
                 "fairlyActiveMinutes" => 20,
                 "veryActiveMinutes" => 15,
                 "lightlyActiveMinutes" => 45,
                 "floors" => 10,
                 "restingHeartRate" => 58
               }
             },
             "2026-05-01"
           ) == w["fitbitAct"]

    assert Oura.decode_oura_hypnogram("1122334", "2026-05-01T23:00:00Z") == w["ouraHypno"]

    assert Oura.from_oura_activity(
             %{
               "data" => [
                 %{
                   "day" => "2026-05-01",
                   "steps" => 9100,
                   "equivalent_walking_distance" => 7200,
                   "total_calories" => 2400,
                   "high_activity_time" => 1200,
                   "medium_activity_time" => 1800,
                   "low_activity_time" => 3600
                 }
               ]
             },
             "2026-05-01"
           ) == w["ouraAct"]
  end

  test "published Sentry no-op/envelope, HelloSign webhooks, HTTP Relay and Stripe Identity KYC",
       %{ref: ref} do
    m = ref["misc"]

    # Sentry no-op when DSN unset + real store submission when DSN set
    assert Sentry.capture_exception([], "noop") == nil
    assert Sentry.capture_message([], "noop") == nil
    assert Sentry.flush([]) == m["sentryNoop"]["flushed"]

    sentry_plug = fn conn ->
      assert conn.request_path == "/api/42/store/"
      assert Plug.Conn.get_req_header(conn, "x-sentry-auth") |> hd() =~ "sentry_key=pub123"
      Plug.Conn.send_resp(conn, 200, ~s({"id":"ok"}))
    end

    assert is_binary(
             Sentry.capture_message(
               [dsn: "https://pub123@sentry.example.test/42", plug: sentry_plug],
               "boom"
             )
           )

    # HelloSign webhook HMAC verification
    hs_ev =
      HelloSign.process_webhook(
        [api_key: "hs-test-key"],
        %{},
        %{
          "event" => %{
            "event_time" => "1700000000",
            "event_type" => "signature_request_signed",
            "event_hash" => m["hsHash"],
            "event_metadata" => %{"related_signature_id" => "sig-1"}
          },
          "signature_request" => %{
            "signature_request_id" => "sr-1",
            "signatures" => [
              %{"signature_id" => "sig-1", "signer_email_address" => "signer@example.test"}
            ]
          }
        }
      )

    assert hs_ev == m["hsWh"]

    # HTTP Relay authorization & forwarding + redirect handling
    assert Relay.authorization_for("proj-1:mac-abc") == m["relayAuth"]

    relay_plug = fn conn ->
      {:ok, raw, conn} = Plug.Conn.read_body(conn)
      assert Plug.Conn.get_req_header(conn, "authorization") == [m["relayAuth"]]
      req = Jason.decode!(raw)

      if req["url"] == "https://api.example.test/old" do
        conn
        |> Plug.Conn.put_resp_header("x-relay-status", "302")
        |> Plug.Conn.put_resp_header("location", "https://api.example.test/new")
        |> Plug.Conn.send_resp(200, "")
      else
        conn
        |> Plug.Conn.put_resp_header("x-relay-status", "200")
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.send_resp(200, ~s({"ok":true}))
      end
    end

    res =
      Relay.get(
        [
          relay_url: "https://relay.internal/egress",
          credential: "proj-1:mac-abc",
          plug: relay_plug
        ],
        "https://api.example.test/old"
      )

    assert res.status == 200
    assert res.data == %{"ok" => true}

    # Stripe Identity webhook verification & parsing
    kyc_ev =
      StripeIdentity.process_webhook(
        [secret_key: "sk_kyc", webhook_secret: m["kycSecret"], now_seconds: m["kycNowSec"]],
        %{"stripe-signature" => m["kycSig"]},
        m["kycBody"]
      )

    assert kyc_ev == m["kycEv"]
  end
end
