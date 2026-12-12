defmodule Molecule.Geolocation.Transport do
  @moduledoc false
  @hosts %{
    "Google Maps" => {"GOOGLE_MAPS_BASE_URL", "https://maps.googleapis.com"},
    "Mapbox" => {"MAPBOX_BASE_URL", "https://api.mapbox.com"},
    "Photon" => {"PHOTON_BASE_URL", "https://photon.komoot.io"},
    "Nominatim" => {"NOMINATIM_BASE_URL", "https://nominatim.openstreetmap.org"}
  }
  defmacro __using__(name) do
    quote do
      @behaviour Molecule.Geolocation
      import Molecule.Geolocation.Transport
      def name, do: unquote(name)
      @impl true
      def distance(opts, a, b, unit), do: Molecule.Geolocation.Hosted.distance(opts, a, b, unit)
    end
  end

  def credential(opts, key, env, label) do
    case opts[key] || Molecule.Secrets.get(env) do
      v when v in [nil, ""] ->
        raise ArgumentError,
              "#{env} environment variable is required for the #{label} geolocation provider."

      v ->
        v
    end
  end

  def get(opts, provider, path, query, headers \\ []) do
    {env, url} = @hosts[provider]
    base = String.trim_trailing(opts[:base_url] || System.get_env(env, url), "/")
    params = for {k, v} <- query, v not in [nil, ""], do: {k, str(v)}

    case Molecule.Services.request(opts,
           method: :get,
           url: base <> path,
           params: params,
           headers: headers,
           receive_timeout: opts[:timeout] || 10000
         ) do
      {:ok, body} -> body
      {:error, {:http, status}} -> raise "#{provider} API request failed with status #{status}"
      {:error, _} -> raise "#{provider} API request failed"
    end
  end

  def str(v) when is_float(v) and trunc(v) == v, do: to_string(trunc(v))
  def str(v), do: to_string(v)
  def pair(a, b), do: str(a) <> "," <> str(b)
  def compact(m), do: Map.reject(m, fn {_, v} -> is_nil(v) end)
  def upper(nil), do: nil
  def upper(v), do: String.upcase(v)
  def join(parts, sep \\ ", "), do: Enum.reject(parts, &(&1 in [nil, ""])) |> Enum.join(sep)

  def bounds([w, s, e, n]) when is_number(w) and is_number(s) and is_number(e) and is_number(n),
    do: %{"northeast" => %{"lat" => n, "lng" => e}, "southwest" => %{"lat" => s, "lng" => w}}

  def bounds(_), do: nil
  def numeric(v) when is_number(v), do: v

  def numeric(v) when is_binary(v) do
    case Float.parse(v) do
      {n, ""} -> if n == trunc(n), do: trunc(n), else: n
      _ -> nil
    end
  end

  def numeric(_), do: nil

  def suggestion(r, name \\ nil) do
    c = r["components"]

    %{
      "placeId" => r["placeId"] || "photon:" <> pair(r["lat"], r["lng"]),
      "mainText" => name || c["street"] || hd(String.split(r["formattedAddress"], ",", parts: 2)),
      "secondaryText" => join([c["city"], c["state"] || c["stateCode"], c["country"]]),
      "description" => r["formattedAddress"],
      "location" => Map.take(r, ["lat", "lng"])
    }
  end
end

defmodule Molecule.Geolocation.Photon do
  use Molecule.Geolocation.Transport, "photon"
  defp text(v) when is_list(v), do: Enum.find_value(v, &text/1)
  defp text(v) when is_binary(v) and v != "", do: v
  defp text(_), do: nil

  defp result(f) do
    with [x, y | _] <- get_in(f, ["geometry", "coordinates"]),
         lat when is_number(lat) <- numeric(y),
         lng when is_number(lng) <- numeric(x) do
      p = f["properties"] || %{}

      c =
        compact(%{
          "streetNumber" => text(p["housenumber"]),
          "street" => text(p["street"]),
          "city" => text(p["city"]),
          "state" => text(p["state"]),
          "country" => text(p["country"]),
          "countryCode" => upper(text(p["countrycode"])),
          "postalCode" => text(p["postcode"]),
          "county" => text(p["county"]),
          "neighborhood" => text(p["district"])
        })

      street = join([c["streetNumber"], c["street"]], " ")
      name = text(p["name"])

      formatted =
        join([if(name != street, do: name), street, c["city"], c["state"], c["country"]])

      id =
        if numeric(p["osm_id"]) && text(p["osm_type"]),
          do: "photon:" <> String.downcase(text(p["osm_type"])) <> str(numeric(p["osm_id"]))

      bbox =
        case p["extent"] do
          [w, n, e, s] -> bounds(Enum.map([w, s, e, n], &numeric/1))
          _ -> nil
        end

      compact(%{
        "lat" => lat,
        "lng" => lng,
        "formattedAddress" => formatted,
        "components" => c,
        "placeId" => id,
        "bounds" => bbox
      })
    else
      _ -> nil
    end
  end

  defp fetch(opts, path, params, countries) do
    data = get(opts, "Photon", path, params, [{"accept", "application/json"}])
    wanted = Enum.map(countries || [], &upper/1)

    for f <- data["features"] || [],
        r = result(f),
        wanted == [] or r["components"]["countryCode"] in wanted,
        do: r
  end

  defp limit(opts), do: min(50, max(1, opts[:limit] || 10))
  defp lang(opts), do: opts[:language] || System.get_env("PHOTON_LANG")
  @impl true
  def geocode(opts, q),
    do: fetch(opts, "/api", [lang: lang(opts), q: q, limit: limit(opts)], opts[:country_codes])

  @impl true
  def reverse_geocode(opts, lat, lng),
    do: fetch(opts, "/reverse", [lang: lang(opts), lat: lat, lon: lng, limit: 1], [])

  @impl true
  def autocomplete(opts, q, o) do
    loc = o["location"]
    radius = o["radius"]

    zoom =
      if loc && is_number(radius) && radius > 0,
        do: min(16, max(1, round(:math.log2(40_075_016 / radius))))

    fetch(
      opts,
      "/api",
      [
        lang: o["language"] || lang(opts),
        q: q,
        limit: min(o["limit"] || limit(opts), 50),
        lat: loc["lat"],
        lon: loc["lng"],
        zoom: zoom
      ],
      o["countries"] || opts[:country_codes]
    )
    |> Enum.map(&suggestion/1)
  end
end

defmodule Molecule.Geolocation.Nominatim do
  use Molecule.Geolocation.Transport, "nominatim"

  defp result(m) do
    p = m["address"] || %{}

    c =
      compact(%{
        "streetNumber" => p["house_number"],
        "street" => p["road"],
        "city" => p["city"] || p["town"] || p["village"] || p["municipality"],
        "state" => p["state"],
        "country" => p["country"],
        "countryCode" => upper(p["country_code"]),
        "postalCode" => p["postcode"],
        "county" => p["county"],
        "neighborhood" => p["neighbourhood"] || p["suburb"]
      })

    bbox =
      case m["boundingbox"] do
        [s, n, w, e] -> bounds(Enum.map([w, s, e, n], &numeric/1))
        _ -> nil
      end

    compact(%{
      "lat" => numeric(m["lat"]),
      "lng" => numeric(m["lon"]),
      "formattedAddress" => m["display_name"],
      "placeId" => str(m["place_id"]),
      "components" => c,
      "bounds" => bbox
    })
  end

  defp fetch(opts, path, params, language) do
    ua = opts[:user_agent] || System.get_env("NOMINATIM_USER_AGENT", "molecule-app")

    query =
      [
        {"format", "jsonv2"},
        {"addressdetails", 1},
        {"accept-language", language || opts[:language]},
        {"email", opts[:email] || System.get_env("NOMINATIM_EMAIL")}
      ] ++ params

    get(opts, "Nominatim", path, query, [{"accept", "application/json"}, {"user-agent", ua}])
  end

  defp codes(list), do: Enum.join(list || [], ",") |> String.downcase()
  @impl true
  def geocode(opts, q),
    do:
      fetch(
        opts,
        "/search",
        [q: q, limit: opts[:limit] || 10, countrycodes: codes(opts[:country_codes])],
        nil
      )
      |> Enum.map(&result/1)

  @impl true
  def reverse_geocode(opts, lat, lng) do
    case fetch(opts, "/reverse", [lat: lat, lon: lng], nil) do
      %{"error" => _} -> []
      m -> [result(m)]
    end
  end

  @impl true
  def autocomplete(opts, q, o) do
    countries = if o["countries"] in [nil, []], do: opts[:country_codes], else: o["countries"]

    viewbox =
      if loc = o["location"] do
        lat = loc["lat"]
        lng = loc["lng"]
        radius = o["radius"] || 50000
        y = radius / 111_320
        x = radius / (111_320 * :math.cos(lat * :math.pi() / 180))
        pair(lng - x, lat - y) <> "," <> pair(lng + x, lat + y)
      end

    params = [
      q: q,
      limit: o["limit"] || min(opts[:limit] || 10, 10),
      countrycodes: codes(countries),
      viewbox: viewbox,
      bounded: if(viewbox, do: 0)
    ]

    fetch(opts, "/search", params, o["language"]) |> Enum.map(&suggestion(result(&1), &1["name"]))
  end
end

defmodule Molecule.Geolocation.Google do
  use Molecule.Geolocation.Transport, "google"

  defp fetch(opts, path, params, label, language \\ nil) do
    key = credential(opts, :api_key, "GOOGLE_MAPS_API_KEY", "Google")
    common = [key: key, language: language || opts[:language], region: opts[:region]]
    data = get(opts, "Google Maps", "/maps/api/" <> path <> "/json", common ++ params)

    unless data["status"] == "OK" or (label != "Timezone" and data["status"] == "ZERO_RESULTS") do
      raise "Google #{label} API error: #{data["status"] || "undefined"} — #{data["error_message"] || "Unknown error"}"
    end

    data
  end

  defp result(m) do
    geo = m["geometry"]

    get = fn key, field ->
      Enum.find_value(m["address_components"], fn c -> if key in c["types"], do: c[field] end)
    end

    long = fn key -> get.(key, "long_name") end

    c =
      compact(%{
        "streetNumber" => long.("street_number"),
        "street" => long.("route"),
        "city" => long.("locality") || long.("sublocality_level_1"),
        "state" => long.("administrative_area_level_1"),
        "stateCode" => get.("administrative_area_level_1", "short_name"),
        "country" => long.("country"),
        "countryCode" => get.("country", "short_name"),
        "postalCode" => long.("postal_code"),
        "county" => long.("administrative_area_level_2"),
        "neighborhood" => long.("neighborhood")
      })

    compact(%{
      "lat" => geo["location"]["lat"],
      "lng" => geo["location"]["lng"],
      "formattedAddress" => m["formatted_address"],
      "components" => c,
      "placeId" => m["place_id"],
      "bounds" => geo["bounds"] || geo["viewport"]
    })
  end

  defp lookup(opts, params) do
    data = fetch(opts, "geocode", params, "Geocoding")
    Enum.map(data["results"] || [], &result/1)
  end

  @impl true
  def geocode(opts, address), do: lookup(opts, address: address)
  @impl true
  def reverse_geocode(opts, lat, lng), do: lookup(opts, latlng: pair(lat, lng))
  @impl true
  def autocomplete(opts, q, o) do
    a = o["location"]

    params = [
      input: q,
      location: if(a, do: pair(a["lat"], a["lng"])),
      radius: o["radius"],
      components: Enum.map_join(o["countries"] || [], "|", &("country:" <> &1)),
      sessiontoken: o["sessionToken"]
    ]

    results =
      fetch(opts, "place/autocomplete", params, "Places Autocomplete", o["language"])[
        "predictions"
      ] || []

    list =
      if o["limit"] in [nil, 0],
        do: results,
        else:
          Enum.take(
            results,
            max(0, if(o["limit"] < 0, do: length(results) + o["limit"], else: o["limit"]))
          )

    for p <- list,
        do:
          compact(%{
            "placeId" => p["place_id"],
            "mainText" => p["structured_formatting"]["main_text"],
            "secondaryText" => p["structured_formatting"]["secondary_text"],
            "description" => p["description"]
          })
  end

  @impl true
  def get_timezone(opts, lat, lng) do
    fetch(
      opts,
      "timezone",
      [location: pair(lat, lng), timestamp: System.system_time(:second)],
      "Timezone"
    )
    |> Map.take(~w(timeZoneId timeZoneName rawOffset dstOffset))
  end
end

defmodule Molecule.Geolocation.Mapbox do
  use Molecule.Geolocation.Transport, "mapbox"

  defp fetch(opts, path, params) do
    token = credential(opts, :access_token, "MAPBOX_ACCESS_TOKEN", "Mapbox")
    get(opts, "Mapbox", "/search/" <> path, [access_token: token] ++ params)
  end

  defp result(m) do
    [lng, lat] = m["geometry"]["coordinates"]
    p = m["properties"]
    a = p["context"]

    c =
      compact(%{
        "streetNumber" => a["address"]["address_number"] || a["address"]["street_number"],
        "street" => a["street"]["name"] || a["address"]["name"],
        "city" => a["place"]["name"],
        "state" => a["region"]["name"],
        "stateCode" => a["region"]["region_code"],
        "country" => a["country"]["name"],
        "countryCode" => upper(a["country"]["country_code"]),
        "postalCode" => a["postcode"]["name"],
        "county" => a["district"]["name"],
        "neighborhood" => a["neighborhood"]["name"]
      })

    compact(%{
      "lat" => lat,
      "lng" => lng,
      "formattedAddress" => p["full_address"] || p["place_formatted"] || p["name"],
      "components" => c,
      "placeId" => p["mapbox_id"],
      "bounds" => bounds(m["bbox"])
    })
  end

  @impl true
  def geocode(opts, address) do
    data =
      fetch(opts, "geocode/v6/forward",
        q: address,
        language: opts[:language],
        country: opts[:country]
      )

    Enum.map(data["features"] || [], &result/1)
  end

  @impl true
  def reverse_geocode(opts, lat, lng) do
    data =
      fetch(opts, "geocode/v6/reverse", latitude: lat, longitude: lng, language: opts[:language])

    Enum.map(data["features"] || [], &result/1)
  end

  @impl true
  def autocomplete(opts, q, o) do
    a = o["location"]

    countries =
      if o["countries"] in [nil, []], do: opts[:country], else: Enum.join(o["countries"], ",")

    params = [
      q: q,
      language: o["language"] || opts[:language],
      country: countries,
      proximity: if(a, do: pair(a["lng"], a["lat"])),
      limit: if(o["limit"], do: min(o["limit"], 10)),
      session_token: o["sessionToken"]
    ]

    data = fetch(opts, "searchbox/v1/suggest", params)

    for p <- data["suggestions"] || [],
        do:
          compact(%{
            "placeId" => p["mapbox_id"],
            "mainText" => p["name"],
            "secondaryText" => p["place_formatted"] || p["full_address"] || "",
            "description" => p["full_address"] || p["place_formatted"] || p["name"]
          })
  end
end
