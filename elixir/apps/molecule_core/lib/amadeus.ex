defmodule Molecule.Amadeus.Shared do
  @moduledoc false

  defmodule Error do
    defexception [:message, :code, :status, :retry_after_seconds]
  end

  @token_table :molecule_amadeus_tokens

  def ensure_token_table do
    if :ets.whereis(@token_table) == :undefined do
      try do
        :ets.new(@token_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  def clear_token_cache do
    if :ets.whereis(@token_table) != :undefined, do: :ets.delete_all_objects(@token_table)
    :ok
  end

  def field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  def field(_, _), do: nil

  def compact(map) when is_map(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  def base_url(opts) do
    explicit = opts[:base_url] || System.get_env("AMADEUS_BASE_URL")

    url =
      cond do
        is_binary(explicit) and explicit != "" ->
          explicit

        opts[:use_production] == true or System.get_env("AMADEUS_USE_PRODUCTION") == "true" ->
          "https://api.amadeus.com"

        true ->
          "https://test.api.amadeus.com"
      end

    String.trim_trailing(url, "/")
  end

  def credentials!(opts) do
    id = opts[:client_id] || System.get_env("AMADEUS_CLIENT_ID")
    secret = opts[:client_secret] || System.get_env("AMADEUS_CLIENT_SECRET")

    if id in [nil, ""] or secret in [nil, ""] do
      raise Error,
        code: "MISSING_CREDENTIALS",
        message:
          "Amadeus credentials are missing. Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET."
    end

    {id, secret}
  end

  def get_token(opts) do
    {id, secret} = credentials!(opts)
    base = base_url(opts)
    skew = Keyword.get(opts, :token_skew_seconds, 30)
    now_ms = opts[:now_ms] || System.system_time(:millisecond)
    ensure_token_table()
    cache_key = {base, id, Keyword.get(opts, :instance_key, :default)}

    case :ets.lookup(@token_table, cache_key) do
      [{^cache_key, token, exp_ms}] when exp_ms > now_ms ->
        token

      _ ->
        req_opts =
          [
            method: :post,
            url: base <> "/v1/security/oauth2/token",
            headers: [{"accept", "application/json"}],
            form: [grant_type: "client_credentials", client_id: id, client_secret: secret],
            retry: false,
            redirect: false,
            receive_timeout: opts[:timeout] || 15_000
          ]
          |> Keyword.merge(Keyword.take(opts, [:plug]))
          |> Molecule.Services.connection()

        case Req.request(req_opts) do
          {:ok, %{status: status, body: %{"access_token" => token} = body}}
          when status in 200..299 and is_binary(token) and token != "" ->
            ttl_sec = max(0, (body["expires_in"] || 1799) - skew)
            :ets.insert(@token_table, {cache_key, token, now_ms + trunc(ttl_sec * 1000)})
            token

          {:ok, %{status: status}} ->
            raise Error,
              code: "TOKEN_MINT_FAILED",
              status: status,
              message: "Amadeus OAuth token request failed with status #{status}"

          {:error, reason} ->
            raise Error,
              code: "TOKEN_MINT_FAILED",
              message: "Amadeus OAuth token request failed: #{inspect(reason)}"
        end
    end
  end

  def request(opts, method, path, extra \\ []) do
    token = get_token(opts)
    url = base_url(opts) <> path

    headers =
      [{"authorization", "Bearer " <> token}, {"accept", "application/json"}] ++
        Keyword.get(extra, :headers, [])

    req_opts =
      [
        method: method,
        url: url,
        headers: headers,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout] || 15_000
      ]
      |> then(fn o ->
        case Keyword.get(extra, :params) do
          nil -> o
          params -> Keyword.put(o, :params, Enum.reject(params, fn {_, v} -> is_nil(v) end))
        end
      end)
      |> then(fn o ->
        case Keyword.get(extra, :body) do
          nil -> o
          b -> Keyword.put(o, :body, Jason.encode!(b))
        end
      end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: 429, headers: resp_headers}} ->
        retry_after = parse_retry_after(resp_headers["retry-after"])

        raise Error,
          code: "RATE_LIMITED",
          status: 429,
          retry_after_seconds: retry_after,
          message: "Amadeus API rate limit exceeded"

      {:ok, %{status: status, body: body}} when status in 200..299 ->
        if is_map(body) and is_list(body["errors"]) and body["errors"] != [] do
          first = hd(body["errors"])
          detail = first["detail"] || first["title"] || "Unknown error"

          raise Error,
            code: "UPSTREAM_ERROR",
            status: status,
            message: "Amadeus rejected the request: #{detail}"
        end

        body

      {:ok, %{status: status}} ->
        raise Error,
          code: "UPSTREAM_ERROR",
          status: status,
          message: "Amadeus API request failed with status #{status}"

      {:error, reason} ->
        raise Error,
          code: "UPSTREAM_ERROR",
          message: "Amadeus API request failed: #{inspect(reason)}"
    end
  end

  defp parse_retry_after([val | _]), do: parse_retry_after(val)

  defp parse_retry_after(val) when is_binary(val) do
    case Integer.parse(String.trim(val)) do
      {n, ""} when n >= 0 -> n
      _ -> nil
    end
  end

  defp parse_retry_after(_), do: nil

  def sum_iso_durations(durations) do
    total_mins =
      Enum.reduce(durations, 0, fn d, acc ->
        case is_binary(d) && Regex.run(~r/^PT(?:(\d+)H)?(?:(\d+)M)?$/, d) do
          [_, h, m] ->
            hi = if h == "", do: 0, else: String.to_integer(h)
            mi = if m == "", do: 0, else: String.to_integer(m)
            acc + hi * 60 + mi

          [_, h] ->
            hi = if h == "", do: 0, else: String.to_integer(h)
            acc + hi * 60

          _ ->
            acc
        end
      end)

    cond do
      total_mins <= 0 -> "PT0M"
      rem(total_mins, 60) == 0 -> "PT#{div(total_mins, 60)}H"
      div(total_mins, 60) == 0 -> "PT#{total_mins}M"
      true -> "PT#{div(total_mins, 60)}H#{rem(total_mins, 60)}M"
    end
  end

  def parse_number(v) when is_number(v), do: v

  def parse_number(v) when is_binary(v) do
    case Float.parse(String.trim(v)) do
      {n, ""} -> if trunc(n) == n, do: trunc(n), else: n
      _ -> nil
    end
  end

  def parse_number(_), do: nil
end

defmodule Molecule.Flights.Amadeus do
  @moduledoc "Amadeus Flight Offers Search and Pricing provider."
  @behaviour Molecule.Flights
  alias Molecule.Amadeus.Shared
  alias Molecule.Amadeus.Shared.Error

  @offer_cache_table :molecule_amadeus_flight_offers
  @cabin_to_amadeus %{
    "economy" => "ECONOMY",
    "premium-economy" => "PREMIUM_ECONOMY",
    "business" => "BUSINESS",
    "first" => "FIRST"
  }
  @amadeus_to_cabin %{
    "ECONOMY" => "economy",
    "PREMIUM_ECONOMY" => "premium-economy",
    "BUSINESS" => "business",
    "FIRST" => "first"
  }
  @traveler_type_map %{
    "ADULT" => "adult",
    "CHILD" => "child",
    "HELD_INFANT" => "held-infant",
    "SEATED_INFANT" => "seated-infant"
  }

  def clear_offer_cache do
    if :ets.whereis(@offer_cache_table) != :undefined,
      do: :ets.delete_all_objects(@offer_cache_table)

    :ok
  end

  defp ensure_offer_cache do
    if :ets.whereis(@offer_cache_table) == :undefined do
      try do
        :ets.new(@offer_cache_table, [:named_table, :public, :set])
      rescue
        ArgumentError -> :ok
      end
    end
  end

  defp cache_offer(opts, offer) do
    ensure_offer_cache()
    limit = Keyword.get(opts, :offer_cache_size, 1000)
    inst = Keyword.get(opts, :instance_key, :default)
    seq = System.unique_integer([:monotonic, :positive])
    :ets.insert(@offer_cache_table, {{inst, offer["id"]}, offer, seq})

    inst_entries =
      @offer_cache_table
      |> :ets.tab2list()
      |> Enum.filter(fn {{k_inst, _}, _, _} -> k_inst == inst end)

    if length(inst_entries) > limit do
      inst_entries
      |> Enum.sort_by(&elem(&1, 2))
      |> Enum.take(length(inst_entries) - limit)
      |> Enum.each(fn {k, _, _} -> :ets.delete(@offer_cache_table, k) end)
    end
  end

  defp lookup_offer(opts, offer_id) do
    ensure_offer_cache()
    inst = Keyword.get(opts, :instance_key, :default)

    case :ets.lookup(@offer_cache_table, {inst, offer_id}) do
      [{_, offer, _}] -> offer
      _ -> nil
    end
  end

  @impl true
  def search_flights(opts \\ [], options) do
    cabin = Shared.field(options, :cabin) || "economy"
    adults = Shared.field(options, :adults) || 1
    children = Shared.field(options, :children)
    infants = Shared.field(options, :infants)
    max_results = Shared.field(options, :maxResults)

    params = [
      originLocationCode: Shared.field(options, :origin),
      destinationLocationCode: Shared.field(options, :destination),
      departureDate: Shared.field(options, :departureDate),
      adults: adults,
      travelClass: Map.get(@cabin_to_amadeus, cabin, "ECONOMY"),
      nonStop: "false",
      returnDate: Shared.field(options, :returnDate),
      children: if(is_integer(children) and children > 0, do: children),
      infants: if(is_integer(infants) and infants > 0, do: infants),
      max: if(is_integer(max_results) and max_results > 0, do: max_results)
    ]

    data = Shared.request(opts, :get, "/v2/shopping/flight-offers", params: params)
    offers = (is_map(data) && data["data"]) || []
    Enum.each(offers, &cache_offer(opts, &1))
    Enum.map(offers, &map_offer/1)
  end

  @impl true
  def get_offer(opts \\ [], offer_id) do
    priced = fetch_priced_offer(opts, offer_id)
    base = map_offer(priced)
    Map.put(base, "travelerPricings", map_traveler_pricings(priced["travelerPricings"] || []))
  end

  @impl true
  def price_offer(opts \\ [], offer_id) do
    priced = fetch_priced_offer(opts, offer_id)
    price_obj = priced["price"] || %{}
    total = Shared.parse_number(price_obj["grandTotal"] || price_obj["total"]) || 0

    %{
      "offerId" => priced["id"] || offer_id,
      "price" => total,
      "currency" => price_obj["currency"] || "",
      "travelerPricings" => map_traveler_pricings(priced["travelerPricings"] || []),
      "pricedAt" => DateTime.utc_now() |> DateTime.to_iso8601()
    }
  end

  defp fetch_priced_offer(opts, offer_id) do
    cached = lookup_offer(opts, offer_id)

    unless cached do
      raise Error,
        code: "UNKNOWN_OFFER",
        message:
          "Amadeus offer '#{offer_id}' is not in the local cache. Call searchFlights() before getOffer()/priceOffer()."
    end

    res =
      Shared.request(opts, :post, "/v1/shopping/flight-offers/pricing",
        headers: [{"content-type", "application/vnd.amadeus+json"}],
        body: %{"data" => %{"type" => "flight-offers-pricing", "flightOffers" => [cached]}}
      )

    case get_in(res, ["data", "flightOffers"]) do
      [first | _] when is_map(first) ->
        first

      _ ->
        raise Error,
          code: "UPSTREAM_ERROR",
          status: 502,
          message: "Amadeus pricing response missing flightOffers"
    end
  end

  defp map_offer(raw) do
    itins = raw["itineraries"] || []
    price_obj = raw["price"] || %{}

    segments =
      for itin <- itins, seg <- itin["segments"] || [] do
        dep = seg["departure"] || %{}
        arr = seg["arrival"] || %{}

        %{
          "departure" => %{
            "airport" => dep["iataCode"],
            "at" => dep["at"],
            "terminal" => dep["terminal"]
          },
          "arrival" => %{
            "airport" => arr["iataCode"],
            "at" => arr["at"],
            "terminal" => arr["terminal"]
          },
          "carrier" => seg["carrierCode"],
          "flightNumber" => seg["number"],
          "aircraft" => get_in(seg, ["aircraft", "code"]),
          "duration" => seg["duration"]
        }
      end

    %{
      "id" => raw["id"],
      "price" => Shared.parse_number(price_obj["grandTotal"] || price_obj["total"]) || 0,
      "currency" => price_obj["currency"] || "",
      "segments" => segments,
      "duration" => Shared.sum_iso_durations(Enum.map(itins, & &1["duration"]))
    }
  end

  defp map_traveler_pricings(list) do
    Enum.map(list, fn tp ->
      cabins =
        (tp["fareDetailsBySegment"] || [])
        |> Enum.map(&Map.get(@amadeus_to_cabin, &1["cabin"]))
        |> Enum.reject(&is_nil/1)
        |> Enum.uniq()

      cabin = if length(cabins) == 1, do: hd(cabins), else: nil
      p = tp["price"] || %{}

      %{
        "travelerId" => tp["travelerId"],
        "travelerType" => Map.get(@traveler_type_map, tp["travelerType"], "adult"),
        "price" => Shared.parse_number(p["total"]) || 0,
        "cabin" => cabin
      }
    end)
  end
end

defmodule Molecule.Hotels.Amadeus do
  @moduledoc "Amadeus Hotel List and Hotel Search v3 provider."
  @behaviour Molecule.Hotels
  alias Molecule.Amadeus.Shared
  alias Molecule.Amadeus.Shared.Error

  @iso_date ~r/^\d{4}-\d{2}-\d{2}$/
  @batch_size 20

  defp validate_dates!(criteria) do
    ci = Shared.field(criteria, :checkInDate)
    co = Shared.field(criteria, :checkOutDate)

    unless is_binary(ci) and Regex.match?(@iso_date, ci) and is_binary(co) and
             Regex.match?(@iso_date, co) do
      raise Error,
        code: "UPSTREAM_ERROR",
        message: "checkInDate and checkOutDate must be ISO YYYY-MM-DD strings"
    end

    {ci, co}
  end

  @impl true
  def search_hotels(opts \\ [], criteria) do
    {check_in, check_out} = validate_dates!(criteria)
    city_code = Shared.field(criteria, :cityCode)
    location = Shared.field(criteria, :location)
    ratings = Shared.field(criteria, :ratings)

    ratings_param =
      case ratings do
        list when is_list(list) and list != [] -> Enum.join(list, ",")
        _ -> nil
      end

    list_res =
      cond do
        is_map(location) ->
          Shared.request(opts, :get, "/v1/reference-data/locations/hotels/by-geocode",
            params: [
              latitude: Shared.field(location, :latitude) || Shared.field(location, :lat),
              longitude: Shared.field(location, :longitude) || Shared.field(location, :lon),
              radius: Shared.field(criteria, :radius),
              ratings: ratings_param
            ]
          )

        is_binary(city_code) and city_code != "" ->
          Shared.request(opts, :get, "/v1/reference-data/locations/hotels/by-city",
            params: [cityCode: city_code, ratings: ratings_param]
          )

        true ->
          raise Error,
            code: "UPSTREAM_ERROR",
            message: "searchHotels requires either cityCode or location"
      end

    hotels =
      for item <- (is_map(list_res) && list_res["data"]) || [] do
        addr = item["address"]
        lines = is_map(addr) && addr["lines"]

        mapped_addr =
          if is_map(addr) do
            Shared.compact(%{
              "countryCode" => addr["countryCode"],
              "cityName" => addr["cityName"],
              "line" => if(is_list(lines) and lines != [], do: Enum.join(lines, ", ")),
              "postalCode" => addr["postalCode"]
            })
          end

        Shared.compact(%{
          "hotelId" => item["hotelId"],
          "name" => item["name"] || item["hotelId"],
          "cityCode" => item["iataCode"],
          "rating" => Shared.parse_number(item["rating"]),
          "latitude" => get_in(item, ["geoCode", "latitude"]),
          "longitude" => get_in(item, ["geoCode", "longitude"]),
          "address" => if(is_map(mapped_addr) and map_size(mapped_addr) > 0, do: mapped_addr),
          "distance" => get_in(item, ["distance", "value"])
        })
      end

    adults = Shared.field(criteria, :adults) || 1
    rooms = Shared.field(criteria, :rooms) || 1

    prices_by_id =
      hotels
      |> Enum.map(& &1["hotelId"])
      |> Enum.reject(&is_nil/1)
      |> Enum.chunk_every(@batch_size)
      |> Enum.reduce(%{}, fn chunk, acc ->
        try do
          res =
            Shared.request(opts, :get, "/v3/shopping/hotel-offers",
              params: [
                hotelIds: Enum.join(chunk, ","),
                checkInDate: check_in,
                checkOutDate: check_out,
                adults: adults,
                roomQuantity: rooms
              ]
            )

          Enum.reduce((is_map(res) && res["data"]) || [], acc, fn entry, a ->
            hid = get_in(entry, ["hotel", "hotelId"])

            cheapest =
              (entry["offers"] || [])
              |> Enum.map(fn o ->
                p = o["price"] || %{}
                tot = Shared.parse_number(p["total"])
                if tot, do: %{"total" => tot, "currency" => p["currency"] || ""}
              end)
              |> Enum.reject(&is_nil/1)
              |> Enum.min_by(& &1["total"], fn -> nil end)

            if hid && cheapest, do: Map.put(a, hid, cheapest), else: a
          end)
        rescue
          _ -> acc
        end
      end)

    Enum.map(hotels, fn h ->
      case Map.get(prices_by_id, h["hotelId"]) do
        nil -> h
        fp -> Map.put(h, "fromPrice", fp)
      end
    end)
  end

  @impl true
  def get_hotel_offers(opts \\ [], hotel_id, criteria) do
    {check_in, check_out} = validate_dates!(criteria)
    adults = Shared.field(criteria, :adults) || 1

    res =
      Shared.request(opts, :get, "/v3/shopping/hotel-offers",
        params: [
          hotelIds: hotel_id,
          checkInDate: check_in,
          checkOutDate: check_out,
          adults: adults
        ]
      )

    for entry <- (is_map(res) && res["data"]) || [],
        offer <- entry["offers"] || [] do
      p = offer["price"] || %{}
      cancellations = get_in(offer, ["policies", "cancellations"])

      refundable =
        cond do
          cancellations == [] ->
            true

          is_list(cancellations) ->
            cond do
              Enum.any?(cancellations, &((&1["numberOfNights"] || 0) > 0)) -> false
              Enum.all?(cancellations, &(&1["numberOfNights"] == 0)) -> true
              true -> nil
            end

          true ->
            nil
        end

      Shared.compact(%{
        "offerId" => offer["id"],
        "hotelId" => get_in(entry, ["hotel", "hotelId"]) || hotel_id,
        "checkInDate" => offer["checkInDate"] || check_in,
        "checkOutDate" => offer["checkOutDate"] || check_out,
        "price" => %{
          "total" => Shared.parse_number(p["total"]) || 0,
          "currency" => p["currency"] || ""
        },
        "roomDescription" => get_in(offer, ["room", "description", "text"]),
        "adults" => get_in(offer, ["guests", "adults"]),
        "rateCode" => offer["rateCode"],
        "refundable" => refundable
      })
    end
  end

  @impl true
  def book_hotel(_opts \\ [], _offer_id, _guest_info) do
    raise Error,
      code: "BOOKING_NOT_SUPPORTED",
      message:
        "Amadeus hotels bond does not support direct booking. Use the provider-hosted checkout flow."
  end
end

defmodule Molecule.Travel.Amadeus do
  @moduledoc "Amadeus multi-vertical trip search provider (flights, hotels, activities)."
  @behaviour Molecule.Travel
  alias Molecule.Amadeus.Shared

  @batch_size 20
  @default_max_hotels 20

  @impl true
  def search_trip_options(opts \\ [], options) do
    travelers = Shared.field(options, :travelers) || %{}
    adults = Shared.field(travelers, :adults) || 1
    children = Shared.field(travelers, :children) || 0
    infants = Shared.field(travelers, :infants) || 0
    include_flights = Shared.field(options, :includeFlights) != false
    include_hotels = Shared.field(options, :includeHotels) != false
    include_activities = Shared.field(options, :includeActivities) == true
    max_per_cat = Shared.field(options, :maxResultsPerCategory)
    origin = Shared.field(options, :origin)
    dest = Shared.field(options, :destination)
    dep = Shared.field(options, :departureDate)
    ret = Shared.field(options, :returnDate)

    # Ensure token minted once before parallel fan-out
    if include_flights or include_hotels or include_activities do
      Shared.get_token(opts)
    end

    flights_task =
      if include_flights do
        Task.async(fn ->
          res =
            Shared.request(opts, :get, "/v2/shopping/flight-offers",
              params: [
                originLocationCode: origin,
                destinationLocationCode: dest,
                departureDate: dep,
                adults: adults,
                returnDate: ret,
                children: if(children > 0, do: children),
                infants: if(infants > 0, do: infants),
                max: if(is_integer(max_per_cat) and max_per_cat > 0, do: max_per_cat)
              ]
            )

          for raw <- (is_map(res) && res["data"]) || [] do
            itins = raw["itineraries"] || []
            p = raw["price"] || %{}

            segments =
              for itin <- itins, seg <- itin["segments"] || [] do
                dep_s = seg["departure"] || %{}
                arr_s = seg["arrival"] || %{}

                %{
                  "departure" => %{
                    "airport" => dep_s["iataCode"],
                    "at" => dep_s["at"],
                    "terminal" => dep_s["terminal"]
                  },
                  "arrival" => %{
                    "airport" => arr_s["iataCode"],
                    "at" => arr_s["at"],
                    "terminal" => arr_s["terminal"]
                  },
                  "carrier" => seg["carrierCode"],
                  "flightNumber" => seg["number"],
                  "duration" => seg["duration"]
                }
              end

            %{
              "id" => raw["id"],
              "price" => %{
                "total" => Shared.parse_number(p["grandTotal"] || p["total"]) || 0,
                "currency" => p["currency"] || ""
              },
              "segments" => segments,
              "duration" => Shared.sum_iso_durations(Enum.map(itins, & &1["duration"]))
            }
          end
        end)
      end

    hotels_task =
      if include_hotels and is_binary(ret) and ret != "" do
        Task.async(fn ->
          max_hotels = max_per_cat || @default_max_hotels

          list_res =
            Shared.request(opts, :get, "/v1/reference-data/locations/hotels/by-city",
              params: [cityCode: dest]
            )

          hotel_ids =
            ((is_map(list_res) && list_res["data"]) || [])
            |> Enum.take(max_hotels)
            |> Enum.map(& &1["hotelId"])
            |> Enum.reject(&is_nil/1)

          hotel_ids
          |> Enum.chunk_every(@batch_size)
          |> Enum.flat_map(fn chunk ->
            try do
              res =
                Shared.request(opts, :get, "/v3/shopping/hotel-offers",
                  params: [
                    hotelIds: Enum.join(chunk, ","),
                    checkInDate: dep,
                    checkOutDate: ret,
                    adults: adults
                  ]
                )

              for entry <- (is_map(res) && res["data"]) || [],
                  offer <- Enum.take(entry["offers"] || [], 1) do
                h = entry["hotel"] || %{}
                p = offer["price"] || %{}

                Shared.compact(%{
                  "id" => h["hotelId"],
                  "name" => h["name"] || h["hotelId"],
                  "price" => %{
                    "total" => Shared.parse_number(p["total"]) || 0,
                    "currency" => p["currency"] || ""
                  },
                  "checkInDate" => offer["checkInDate"] || dep,
                  "checkOutDate" => offer["checkOutDate"] || ret
                })
              end
            rescue
              _ -> []
            end
          end)
          |> Enum.take(max_hotels)
        end)
      end

    activities_task =
      if include_activities do
        Task.async(fn ->
          search_activities(opts, %{destination: dest, maxResults: max_per_cat})
        end)
      end

    %{
      "flights" => if(flights_task, do: Task.await(flights_task, :infinity), else: []),
      "hotels" => if(hotels_task, do: Task.await(hotels_task, :infinity), else: []),
      "cars" => [],
      "activities" => if(activities_task, do: Task.await(activities_task, :infinity), else: [])
    }
  end

  @impl true
  def search_activities(opts \\ [], options) do
    dest = Shared.field(options, :destination)

    coords =
      cond do
        is_binary(dest) ->
          res =
            Shared.request(opts, :get, "/v1/reference-data/locations/cities",
              params: [keyword: dest, max: 1]
            )

          case (is_map(res) && res["data"]) || [] do
            [%{"geoCode" => %{"latitude" => lat, "longitude" => lon}} | _] -> {lat, lon}
            _ -> nil
          end

        is_map(dest) ->
          {Shared.field(dest, :lat) || Shared.field(dest, :latitude),
           Shared.field(dest, :lon) || Shared.field(dest, :longitude)}

        true ->
          nil
      end

    case coords do
      {lat, lon} when is_number(lat) and is_number(lon) ->
        res =
          Shared.request(opts, :get, "/v1/shopping/activities",
            params: [latitude: lat, longitude: lon, radius: Shared.field(options, :radius)]
          )

        max_res = Shared.field(options, :maxResults)

        items =
          for a <- (is_map(res) && res["data"]) || [] do
            p = a["price"] || %{}
            geo = a["geoCode"]
            pics = a["pictures"] || []

            Shared.compact(%{
              "id" => a["id"],
              "name" => a["name"],
              "price" =>
                if(is_map(p) and p["amount"] != nil,
                  do: %{
                    "total" => Shared.parse_number(p["amount"]) || 0,
                    "currency" => p["currencyCode"] || ""
                  }
                ),
              "description" => a["shortDescription"] || a["description"],
              "location" =>
                if(is_map(geo) and is_number(geo["latitude"]) and is_number(geo["longitude"]),
                  do: %{"lat" => geo["latitude"], "lon" => geo["longitude"]}
                ),
              "pictureUrl" => List.first(pics),
              "bookingUrl" => a["bookingLink"],
              "minimumDuration" => a["minimumDuration"]
            })
          end

        if is_integer(max_res) and max_res > 0, do: Enum.take(items, max_res), else: items

      _ ->
        []
    end
  end

  @impl true
  def search_cars(_opts \\ [], _options), do: []
end
