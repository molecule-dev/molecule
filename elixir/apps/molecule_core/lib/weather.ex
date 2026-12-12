defmodule Molecule.Weather.Forecast do
  @moduledoc false
  @labels %{
    0 => "Clear sky",
    1 => "Mainly clear",
    2 => "Partly cloudy",
    3 => "Overcast",
    45 => "Fog",
    48 => "Fog",
    51 => "Light drizzle",
    53 => "Moderate drizzle",
    55 => "Dense drizzle",
    56 => "Freezing drizzle",
    57 => "Freezing drizzle",
    61 => "Light rain",
    63 => "Moderate rain",
    65 => "Heavy rain",
    66 => "Freezing rain",
    67 => "Freezing rain",
    71 => "Light snow",
    73 => "Moderate snow",
    75 => "Heavy snow",
    77 => "Snow grains",
    80 => "Light rain showers",
    81 => "Moderate rain showers",
    82 => "Violent rain showers",
    85 => "Light snow showers",
    86 => "Heavy snow showers",
    95 => "Thunderstorm",
    96 => "Thunderstorm with hail",
    99 => "Thunderstorm with hail"
  }
  def summary(code), do: Map.get(@labels, code, "Unknown")

  def wind(speed, direction, gust) do
    wind = %{"speedKmh" => speed, "directionDeg" => direction}
    if is_nil(gust), do: wind, else: Map.put(wind, "gustKmh", gust)
  end

  def fetch(opts, name, url, params) do
    args = [
      method: :get,
      url: url,
      params: params,
      headers: [{"accept", "application/json"}],
      receive_timeout: opts[:timeout] || 10000
    ]

    case Molecule.Services.request(opts, args) do
      {:ok, body} -> body
      {:error, {:http, status}} -> raise "#{name} API request failed with status #{status}"
      _ -> raise "#{name} API request failed"
    end
  end

  def iso(dt), do: DateTime.to_iso8601(%{dt | microsecond: {elem(dt.microsecond, 0), 3}})
end

defmodule Molecule.Weather.OpenMeteo do
  @behaviour Molecule.Weather
  alias Molecule.Weather.Forecast

  @hourly ~w(temperature_2m apparent_temperature relative_humidity_2m precipitation wind_speed_10m wind_direction_10m wind_gusts_10m weather_code)
  @daily ~w(temperature_2m_min temperature_2m_max apparent_temperature_min apparent_temperature_max relative_humidity_2m_mean precipitation_sum wind_speed_10m_max wind_direction_10m_dominant wind_gusts_10m_max weather_code)
  defdelegate summary(code), to: Forecast

  defp fetch(opts, loc, block, days \\ nil) do
    url =
      opts[:base_url] || System.get_env("OPEN_METEO_BASE_URL", "https://api.open-meteo.com/v1")

    key = opts[:api_key] || System.get_env("OPEN_METEO_API_KEY")
    fields = if block == "daily", do: @daily, else: @hourly

    params = %{
      "latitude" => loc["lat"],
      "longitude" => loc["lon"],
      "timezone" => loc["timezone"] || opts[:default_timezone] || "auto",
      block => Enum.join(fields, ","),
      "forecast_days" => days,
      "apikey" => key
    }

    Forecast.fetch(
      opts,
      "Open-Meteo",
      url <> "/forecast",
      Map.reject(params, fn {_, v} -> is_nil(v) end)
    )
  end

  defp iso(value) do
    value =
      case byte_size(value) do
        10 -> value <> "T00:00:00Z"
        16 -> value <> ":00"
        _ -> value
      end

    case DateTime.from_iso8601(value) do
      {:ok, dt, _} ->
        Forecast.iso(dt)

      _ ->
        # JS Date parses date-only values as UTC and zone-less timestamps in local time.
        wall = NaiveDateTime.from_iso8601!(value)

        utc =
          case :calendar.local_time_to_universal_time_dst(NaiveDateTime.to_erl(wall)) do
            [] ->
              wall
              |> NaiveDateTime.add(-3600)
              |> NaiveDateTime.to_erl()
              |> :calendar.local_time_to_universal_time_dst()
              |> hd()
              |> NaiveDateTime.from_erl!()
              |> NaiveDateTime.add(3600)

            choices ->
              NaiveDateTime.from_erl!(Enum.min(choices))
          end

        %{utc | microsecond: wall.microsecond}
        |> DateTime.from_naive!("Etc/UTC")
        |> Forecast.iso()
    end
  end

  defp map(row, daily) do
    code = row["weather_code"]
    common = %{"code" => code, "summary" => summary(code)}

    data =
      if daily do
        %{
          "date" => iso(row["time"]),
          "temperatureMinC" => row["temperature_2m_min"],
          "temperatureMaxC" => row["temperature_2m_max"],
          "feelsLikeMinC" => row["apparent_temperature_min"],
          "feelsLikeMaxC" => row["apparent_temperature_max"],
          "humidity" => row["relative_humidity_2m_mean"],
          "precipitationMm" => row["precipitation_sum"],
          "wind" =>
            Forecast.wind(
              row["wind_speed_10m_max"],
              row["wind_direction_10m_dominant"],
              row["wind_gusts_10m_max"]
            )
        }
      else
        %{
          "time" => iso(row["time"]),
          "temperatureC" => row["temperature_2m"],
          "feelsLikeC" => row["apparent_temperature"],
          "humidity" => row["relative_humidity_2m"],
          "precipitationMm" => row["precipitation"],
          "wind" =>
            Forecast.wind(row["wind_speed_10m"], row["wind_direction_10m"], row["wind_gusts_10m"])
        }
      end

    Map.merge(common, data)
  end

  defp rows(nil, _, _), do: []

  defp rows(block, count, daily) do
    fields = if daily, do: @daily, else: @hourly
    keys = ["time" | fields]

    Enum.map(keys, &Map.fetch!(block, &1))
    |> Stream.zip()
    |> Enum.take(max(0, ceil(count)))
    |> Enum.map(fn tuple -> map(Map.new(Enum.zip(keys, Tuple.to_list(tuple))), daily) end)
  end

  @impl true
  def get_current(opts, loc) do
    case fetch(opts, loc, "current") do
      %{"current" => row} when is_map(row) ->
        map(row, false)

      %{"hourly" => block} when is_map(block) ->
        List.first(rows(block, 1, false)) ||
          raise "Open-Meteo response contained neither a current nor an hourly block"

      _ ->
        raise "Open-Meteo response did not include a current weather block"
    end
  end

  @impl true
  def get_forecast(opts, loc, count) do
    days = count || 7
    rows(fetch(opts, loc, "daily", days)["daily"], days, true)
  end

  @impl true
  def get_hourly(opts, loc, count) do
    hours = count || 24
    rows(fetch(opts, loc, "hourly", max(1, ceil(hours / 24)))["hourly"], hours, false)
  end
end

defmodule Molecule.Weather.OpenWeather do
  @behaviour Molecule.Weather
  alias Molecule.Weather.Forecast
  defdelegate summary(code), to: Forecast

  def wmo(code) do
    cond do
      code in 200..299 -> 95
      code in [300, 310, 313] -> 51
      code in [302, 312, 314] -> 55
      code in 300..399 -> 53
      code == 500 -> 61
      code in 502..504 -> 65
      code == 511 -> 66
      code == 520 -> 80
      code == 521 -> 81
      code in [522, 531] -> 82
      code in 500..599 -> 63
      code == 600 -> 71
      code == 602 -> 75
      code in [611, 612, 613, 615, 616] -> 67
      code == 620 -> 85
      code in [621, 622] -> 86
      code in 600..699 -> 73
      code in 700..799 -> 45
      code in 800..804 -> min(code - 800, 3)
      true -> 0
    end
  end

  defp fetch(opts, loc, exclude) do
    url =
      opts[:base_url] ||
        System.get_env("OPENWEATHER_BASE_URL", "https://api.openweathermap.org/data/3.0")

    key = opts[:api_key] || Molecule.Secrets.get("OPENWEATHER_API_KEY")

    if key in [nil, ""],
      do:
        raise(
          "OpenWeather API key is not configured. Set OPENWEATHER_API_KEY or pass `apiKey` to createProvider()."
        )

    try do
      Forecast.fetch(opts, "OpenWeather", url <> "/onecall",
        lat: loc["lat"],
        lon: loc["lon"],
        appid: key,
        units: "metric",
        exclude: exclude
      )
    rescue
      e ->
        msg = Exception.message(e) |> String.replace(key, "[REDACTED]")
        reraise RuntimeError, [message: msg], __STACKTRACE__
    end
  end

  defp map(row, daily) do
    time = DateTime.from_unix!(row["dt"]) |> Forecast.iso()
    code = wmo(List.first(row["weather"])["id"] || 800)

    wind =
      Forecast.wind(
        row["wind_speed"] * 3.6,
        row["wind_deg"],
        row["wind_gust"] && row["wind_gust"] * 3.6
      )

    common = %{
      "wind" => wind,
      "humidity" => row["humidity"],
      "code" => code,
      "summary" => summary(code)
    }

    data =
      if daily do
        periods = Map.take(row["feels_like"], ~w(morn day eve night)) |> Map.values()

        %{
          "date" => time,
          "temperatureMinC" => row["temp"]["min"],
          "temperatureMaxC" => row["temp"]["max"],
          "feelsLikeMinC" => Enum.min(periods),
          "feelsLikeMaxC" => Enum.max(periods),
          "precipitationMm" => (row["rain"] || 0) + (row["snow"] || 0)
        }
      else
        %{
          "time" => time,
          "temperatureC" => row["temp"],
          "feelsLikeC" => row["feels_like"],
          "precipitationMm" => (row["rain"]["1h"] || 0) + (row["snow"]["1h"] || 0)
        }
      end

    Map.merge(common, data)
  end

  @impl true
  def get_current(opts, loc) do
    data = fetch(opts, loc, "minutely,hourly,daily")

    row =
      data["current"] || List.first(data["hourly"] || []) ||
        raise "OpenWeather response did not include a current weather block"

    map(row, false)
  end

  @impl true
  def get_forecast(opts, loc, count),
    do: rows(fetch(opts, loc, "current,minutely,hourly")["daily"], count || 7, true)

  @impl true
  def get_hourly(opts, loc, count),
    do: rows(fetch(opts, loc, "current,minutely,daily")["hourly"], count || 24, false)

  defp rows(data, n, daily),
    do: for(row <- Enum.take(data || [], max(0, ceil(n))), row, do: map(row, daily))
end
