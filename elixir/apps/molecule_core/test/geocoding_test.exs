defmodule Molecule.GeocodingTest do
  use ExUnit.Case, async: true
  alias Molecule.Geolocation

  for {kind, mod, count} <- [
        {"photon", Geolocation.Photon, 8},
        {"nominatim", Geolocation.Nominatim, 9},
        {"mapbox", Geolocation.Mapbox, 8},
        {"google", Geolocation.Google, 20}
      ] do
    test "published #{kind} coordinates, reverse lookup, autocomplete, distance, request parameters and service errors" do
      check(unquote(kind), unquote(mod), unquote(count))
    end
  end

  defp check(kind, mod, count) do
    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/geocoding.mjs", __DIR__), kind])

    ref = Jason.decode!(raw)
    assert length(ref["rows"]) == count
    assert mod.name() == kind

    for [unit, n] <- ref["distances"] do
      assert_in_delta mod.distance(
                        [],
                        %{"lat" => 45, "lng" => -74},
                        %{"lat" => 40, "lng" => -70},
                        unit
                      ),
                      n,
                      1.0e-8
    end

    for row <- ref["rows"] do
      plug = fn conn ->
        send(
          self(),
          {:request, conn.request_path, URI.decode_query(conn.query_string),
           List.first(Plug.Conn.get_req_header(conn, "user-agent"))}
        )

        conn |> Plug.Conn.put_status(row["status"]) |> Req.Test.json(row["body"])
      end

      opts = [
        base_url: "http://localhost",
        api_key: "test",
        access_token: "test",
        user_agent: "test-client",
        email: "team@example.test",
        language: "en",
        country: "CA",
        region: "CA",
        limit: 60,
        country_codes: ["ca"],
        plug: plug
      ]

      perform = fn ->
        case {row["op"], row["args"]} do
          {"geocode", [q]} -> mod.geocode(opts, q)
          {"reverseGeocode", [lat, lng]} -> mod.reverse_geocode(opts, lat, lng)
          {"autocomplete", [q | args]} -> mod.autocomplete(opts, q, List.first(args))
          {"getTimezone", [lat, lng]} -> mod.get_timezone(opts, lat, lng)
        end
      end

      if msg = row["error"] do
        assert_raise RuntimeError, msg, perform
      else
        assert perform.() == row["value"]
      end

      assert_received {:request, path, params, ua}
      assert path == row["path"]
      if row["ua"], do: assert(ua == row["ua"])

      if row["query"]["timestamp"],
        do:
          assert_in_delta(
            String.to_integer(params["timestamp"]),
            String.to_integer(row["query"]["timestamp"]),
            5
          )

      assert Map.delete(params, "timestamp") == Map.delete(row["query"], "timestamp")
    end
  end

  for {kind, mod, key, url} <- [
        {"google", Geolocation.Google, "GOOGLE_MAPS_API_KEY", "https://maps.googleapis.com"},
        {"mapbox", Geolocation.Mapbox, "MAPBOX_ACCESS_TOKEN", "https://api.mapbox.com"}
      ] do
    if System.get_env(key) not in [nil, ""] do
      @tag :vendor
      test "live #{kind} geocoding locates the Eiffel Tower street address in Paris" do
        mod = unquote(mod)

        results =
          try do
            mod.geocode([base_url: unquote(url)], "5 Avenue Anatole France, 75007 Paris, France")
          rescue
            _ -> flunk("The geocoding service declined the lookup or was unavailable")
          end

        assert Enum.any?(results, fn r ->
                 abs(r["lat"] - 48.8584) < 0.01 and abs(r["lng"] - 2.2945) < 0.01 and
                   r["components"]["countryCode"] == "FR"
               end)
      end
    end
  end
end
