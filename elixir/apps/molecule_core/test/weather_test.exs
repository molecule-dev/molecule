defmodule Molecule.WeatherTest do
  use ExUnit.Case
  alias Molecule.Weather

  setup do
    on_exit(fn -> Molecule.Bond.unbond("weather") end)
  end

  for {provider, name} <- [
        {Weather.OpenMeteo, "open-meteo"},
        {Weather.OpenWeather, "openweather"}
      ] do
    @provider provider
    @name name
    test "published #{@name} requests, WMO codes, forecasts and errors" do
      {json, 0} =
        System.cmd("node", [Path.expand("../../../reference/weather.mjs", __DIR__), @name])

      ref = Jason.decode!(json)
      assert Enum.map(0..109, &@provider.summary/1) == ref["labels"]

      if @provider == Weather.OpenWeather,
        do: assert(Enum.map(0..909, &Weather.OpenWeather.wmo/1) == ref["codes"])

      assert length(ref["cases"]) == 9

      for c <- ref["cases"] do
        plug = fn conn ->
          assert conn.request_path == c["path"]
          assert URI.decode_query(conn.query_string) == c["params"]
          assert Plug.Conn.get_req_header(conn, "accept") == [c["accept"]]
          Plug.Conn.put_status(conn, c["status"]) |> Req.Test.json(c["payload"])
        end

        Weather.set_provider(@provider, api_key: "fixture", default_timezone: "UTC", plug: plug)

        call = fn ->
          args = if is_nil(c["count"]), do: [ref["loc"]], else: [ref["loc"], c["count"]]
          apply(Weather, Molecule.Provider.function(c["op"]), args)
        end

        if c["error"],
          do: assert_raise(RuntimeError, c["error"], call),
          else: assert(call.() == c["result"])
      end
    end
  end

  @tag :vendor
  test "Open-Meteo returns current metric observations over HTTPS" do
    Weather.set_provider(Weather.OpenMeteo)
    result = Weather.get_current(%{"lat" => 45.1, "lon" => -1.5, "timezone" => "UTC"})
    assert is_number(result["temperatureC"])
    assert is_number(result["wind"]["speedKmh"])
    assert {:ok, _, 0} = DateTime.from_iso8601(result["time"])
    assert result["summary"] == Weather.OpenMeteo.summary(result["code"])
  end
end
