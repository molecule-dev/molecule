defmodule Molecule.Shipping.Helpers do
  @moduledoc false

  def field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  def field(_, _), do: nil
  def compact(map) when is_map(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)

  def round4(n) when is_number(n), do: Float.round(n * 1.0, 4)

  def to_inches(val, unit) do
    case unit || "in" do
      "in" ->
        round4(val)

      "cm" ->
        round4(val / 2.54)

      other ->
        raise ArgumentError, ~s|Unsupported distanceUnit "#{other}"; expected "in" or "cm".|
    end
  end

  def to_ounces(val, unit) do
    case unit || "lb" do
      "oz" ->
        round4(val)

      "lb" ->
        round4(val * 16)

      "g" ->
        round4(val / 28.3495)

      "kg" ->
        round4(val * 1000 / 28.3495)

      other ->
        raise ArgumentError,
              ~s|Unsupported massUnit "#{other}"; expected "lb", "oz", "kg", or "g".|
    end
  end

  def redact(msg) when is_binary(msg) do
    msg
    |> String.replace(~r/EZ[AT]K[A-Za-z0-9]+/, "[REDACTED]")
    |> String.replace(~r/shippo_(?:test|live)_[A-Za-z0-9]+/, "[REDACTED]")
    |> String.replace(~r/(?:Basic|Bearer|ShippoToken)\s+\S+/i, "[REDACTED]")
  end

  def parse_float(v) when is_number(v), do: v

  def parse_float(v) when is_binary(v) do
    case Float.parse(String.trim(v)) do
      {n, _} -> if trunc(n) == n, do: trunc(n), else: n
      :error -> 0
    end
  end

  def parse_float(_), do: 0
end

defmodule Molecule.Shipping.EasyPost do
  @moduledoc "EasyPost v2 shipping rates, labels, refunds, and tracking provider."
  @behaviour Molecule.Shipping
  alias Molecule.Shipping.Helpers

  @default_api_url "https://api.easypost.com/v2"
  @carriers ~w(usps ups fedex dhl_express dhl_ecommerce canada_post royal_mail australia_post aramex on_trac lasership amazon_mws)

  @impl true
  def list_supported_carriers(_opts \\ []), do: @carriers

  defp api_key!(opts) do
    key = opts[:api_key] || System.get_env("EASYPOST_API_KEY")

    if key in [nil, ""] do
      raise RuntimeError,
            "EASYPOST_API_KEY is not set. Shipping label and tracking calls will fail."
    end

    key
  end

  defp base_url(opts) do
    (opts[:api_url] || System.get_env("EASYPOST_API_URL") || @default_api_url)
    |> String.trim_trailing("/")
  end

  defp request(opts, method, path, body \\ nil) do
    key = api_key!(opts)
    auth = "Basic " <> Base.encode64(key <> ":")

    headers =
      [{"authorization", auth}, {"accept", "application/json"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    req_opts =
      [
        method: method,
        url: base_url(opts) <> path,
        headers: headers,
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o -> if body != nil, do: Keyword.put(o, :body, Jason.encode!(body)), else: o end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: raw}} when status in 200..299 ->
        case Jason.decode(raw) do
          {:ok, decoded} ->
            decoded

          {:error, err} ->
            raise RuntimeError,
                  Helpers.redact("EasyPost returned invalid JSON: #{Exception.message(err)}")
        end

      {:ok, %{status: status, body: raw}} ->
        raise RuntimeError, Helpers.redact("EasyPost API error (#{status}): #{raw}")

      {:error, reason} ->
        raise RuntimeError, Helpers.redact("EasyPost request failed: #{inspect(reason)}")
    end
  end

  defp to_address(addr) do
    Helpers.compact(%{
      "name" => Helpers.field(addr, :name),
      "company" => Helpers.field(addr, :company),
      "street1" => Helpers.field(addr, :street1),
      "street2" => Helpers.field(addr, :street2),
      "city" => Helpers.field(addr, :city),
      "state" => Helpers.field(addr, :state),
      "zip" => Helpers.field(addr, :postalCode),
      "country" => Helpers.field(addr, :country),
      "phone" => Helpers.field(addr, :phone),
      "email" => Helpers.field(addr, :email)
    })
  end

  defp map_rate(r) do
    days = r["delivery_days"] || r["est_delivery_days"]
    latest = r["delivery_date"]

    est =
      Helpers.compact(%{
        "businessDays" => days,
        "latest" => latest
      })

    Helpers.compact(%{
      "rateId" => r["id"],
      "carrier" => String.downcase(r["carrier"] || ""),
      "service" => r["service"] || "",
      "amount" => %{
        "amount" => to_string(r["rate"] || "0"),
        "currency" => r["currency"] || "USD"
      },
      "deliveryEstimate" => if(map_size(est) > 0, do: est)
    })
  end

  @impl true
  def create_shipment(opts \\ [], shipment) do
    parcels = Helpers.field(shipment, :parcels) || []

    cond do
      parcels == [] ->
        raise ArgumentError, "createShipment requires at least one parcel."

      length(parcels) > 1 ->
        raise ArgumentError,
              "@molecule/api-shipping-easypost supports a single parcel per shipment; got #{length(parcels)}. An EasyPost shipment accepts exactly one parcel — send each parcel as its own shipment, or use @molecule/api-shipping-shippo, which quotes multi-piece shipments."

      true ->
        p = hd(parcels)
        du = Helpers.field(p, :distanceUnit) || "in"
        mu = Helpers.field(p, :massUnit) || "lb"

        parcel_payload = %{
          "length" => Helpers.to_inches(Helpers.field(p, :length), du),
          "width" => Helpers.to_inches(Helpers.field(p, :width), du),
          "height" => Helpers.to_inches(Helpers.field(p, :height), du),
          "weight" => Helpers.to_ounces(Helpers.field(p, :weight), mu)
        }

        res =
          request(opts, :post, "/shipments", %{
            "shipment" => %{
              "from_address" => to_address(Helpers.field(shipment, :from)),
              "to_address" => to_address(Helpers.field(shipment, :to)),
              "parcel" => parcel_payload
            }
          })

        %{
          "shipmentId" => res["id"],
          "rates" => Enum.map(res["rates"] || [], &map_rate/1)
        }
    end
  end

  @impl true
  def get_rates(opts \\ [], shipment), do: create_shipment(opts, shipment)["rates"]

  @impl true
  def create_label(opts \\ [], shipment_id, rate) do
    rate_id = Helpers.field(rate, :rateId)

    if rate_id in [nil, ""] do
      raise ArgumentError, "createLabel requires rate.rateId from a prior getRates() call."
    end

    res =
      request(opts, :post, "/shipments/#{URI.encode_www_form(shipment_id)}/buy", %{
        "rate" => %{"id" => rate_id}
      })

    sel = res["selected_rate"] || %{}

    %{
      "id" => res["id"],
      "trackingNumber" => res["tracking_code"] || "",
      "labelUrl" => get_in(res, ["postage_label", "label_url"]) || "",
      "carrier" => String.downcase(sel["carrier"] || Helpers.field(rate, :carrier) || ""),
      "service" => sel["service"] || Helpers.field(rate, :service) || "",
      "amount" => Helpers.parse_float(sel["rate"] || Helpers.field(rate, :amount))
    }
  end

  @impl true
  def void_label(opts \\ [], label_id) do
    request(opts, :post, "/shipments/#{URI.encode_www_form(label_id)}/refund")
    :ok
  end

  @impl true
  def track_package(opts \\ [], carrier, tracking_number) do
    res =
      request(opts, :post, "/trackers", %{
        "tracker" => %{"carrier" => carrier, "tracking_code" => tracking_number}
      })

    events =
      Enum.map(res["tracking_details"] || [], fn d ->
        loc_obj = d["tracking_location"] || %{}

        loc =
          [loc_obj["city"], loc_obj["state"], loc_obj["country"]]
          |> Enum.filter(&(is_binary(&1) and &1 != ""))
          |> Enum.join(", ")

        Helpers.compact(%{
          "timestamp" => d["datetime"] || "1970-01-01T00:00:00.000Z",
          "status" => map_status(d["status"]),
          "message" => d["message"] || "",
          "location" => if(loc != "", do: loc)
        })
      end)

    Helpers.compact(%{
      "carrier" => String.downcase(res["carrier"] || carrier),
      "trackingNumber" => res["tracking_code"] || tracking_number,
      "status" => map_status(res["status"]),
      "estimatedDelivery" => res["est_delivery_date"],
      "events" => events
    })
  end

  defp map_status(nil), do: "unknown"

  defp map_status(status) do
    case String.downcase(to_string(status)) do
      s
      when s in ~w(pre_transit in_transit out_for_delivery delivered available_for_pickup return_to_sender) ->
        s

      s when s in ~w(failure cancelled error) ->
        "failure"

      _ ->
        "unknown"
    end
  end
end

defmodule Molecule.Shipping.Shippo do
  @moduledoc "Shippo multi-parcel shipping rates, labels, refunds, and tracking provider."
  @behaviour Molecule.Shipping
  alias Molecule.Shipping.Helpers

  @default_api_url "https://api.goshippo.com"
  @carriers ~w(usps ups fedex dhl_express dhl_ecommerce canada_post royal_mail australia_post aramex on_trac lasership purolator)

  @impl true
  def list_supported_carriers(_opts \\ []), do: @carriers

  defp api_key!(opts) do
    key = opts[:api_key] || System.get_env("SHIPPO_API_KEY")

    if key in [nil, ""] do
      raise RuntimeError,
            "SHIPPO_API_KEY is not set. Shipping label and tracking calls will fail."
    end

    key
  end

  defp base_url(opts) do
    (opts[:api_url] || System.get_env("SHIPPO_API_URL") || @default_api_url)
    |> String.trim_trailing("/")
  end

  defp request(opts, method, path, body \\ nil) do
    key = api_key!(opts)

    headers =
      [{"authorization", "ShippoToken " <> key}, {"accept", "application/json"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    req_opts =
      [
        method: method,
        url: base_url(opts) <> path,
        headers: headers,
        decode_body: false,
        retry: false,
        redirect: false,
        receive_timeout: opts[:timeout_ms] || 15_000
      ]
      |> then(fn o -> if body != nil, do: Keyword.put(o, :body, Jason.encode!(body)), else: o end)
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.request(req_opts) do
      {:ok, %{status: status, body: raw}} when status in 200..299 ->
        case Jason.decode(raw) do
          {:ok, decoded} ->
            decoded

          {:error, err} ->
            raise RuntimeError,
                  Helpers.redact("Shippo returned invalid JSON: #{Exception.message(err)}")
        end

      {:ok, %{status: status, body: raw}} ->
        raise RuntimeError, Helpers.redact("Shippo API error (#{status}): #{raw}")

      {:error, reason} ->
        raise RuntimeError, Helpers.redact("Shippo request failed: #{inspect(reason)}")
    end
  end

  defp to_address(addr) do
    Helpers.compact(%{
      "name" => Helpers.field(addr, :name),
      "company" => Helpers.field(addr, :company),
      "street1" => Helpers.field(addr, :street1),
      "street2" => Helpers.field(addr, :street2),
      "city" => Helpers.field(addr, :city),
      "state" => Helpers.field(addr, :state),
      "zip" => Helpers.field(addr, :postalCode),
      "country" => Helpers.field(addr, :country),
      "phone" => Helpers.field(addr, :phone),
      "email" => Helpers.field(addr, :email)
    })
  end

  @impl true
  def create_shipment(opts \\ [], shipment) do
    parcels = Helpers.field(shipment, :parcels) || []

    if parcels == [] do
      raise ArgumentError, "createShipment requires at least one parcel."
    end

    mapped_parcels =
      Enum.map(parcels, fn p ->
        %{
          "length" => to_string(Helpers.field(p, :length)),
          "width" => to_string(Helpers.field(p, :width)),
          "height" => to_string(Helpers.field(p, :height)),
          "distance_unit" => Helpers.field(p, :distanceUnit) || "in",
          "weight" => to_string(Helpers.field(p, :weight)),
          "mass_unit" => Helpers.field(p, :massUnit) || "lb"
        }
      end)

    res =
      request(opts, :post, "/shipments/", %{
        "address_from" => to_address(Helpers.field(shipment, :from)),
        "address_to" => to_address(Helpers.field(shipment, :to)),
        "parcels" => mapped_parcels,
        "async" => false
      })

    rates =
      Enum.map(res["rates"] || [], fn r ->
        days = r["estimated_days"]

        Helpers.compact(%{
          "rateId" => r["object_id"],
          "carrier" => String.downcase(r["provider"] || ""),
          "service" =>
            get_in(r, ["servicelevel", "name"]) || get_in(r, ["servicelevel", "token"]) || "",
          "amount" => %{
            "amount" => to_string(r["amount"] || "0"),
            "currency" => r["currency"] || "USD"
          },
          "deliveryEstimate" => if(days != nil, do: %{"businessDays" => days})
        })
      end)

    %{"shipmentId" => res["object_id"], "rates" => rates}
  end

  @impl true
  def get_rates(opts \\ [], shipment), do: create_shipment(opts, shipment)["rates"]

  @impl true
  def create_label(opts \\ [], _shipment_id, rate) do
    rate_id = Helpers.field(rate, :rateId)

    if rate_id in [nil, ""] do
      raise ArgumentError, "createLabel requires rate.rateId from a prior getRates() call."
    end

    res =
      request(opts, :post, "/transactions/", %{
        "rate" => rate_id,
        "label_file_type" => "PDF",
        "async" => false
      })

    status = res["status"]

    if is_binary(status) and String.upcase(status) != "SUCCESS" do
      msgs =
        (res["messages"] || [])
        |> Enum.map(fn m -> if is_map(m), do: m["text"] || inspect(m), else: to_string(m) end)
        |> Enum.join("; ")

      raise RuntimeError, "Shippo transaction failed: #{if msgs != "", do: msgs, else: status}"
    end

    %{
      "id" => res["object_id"],
      "trackingNumber" => res["tracking_number"] || "",
      "labelUrl" => res["label_url"] || "",
      "carrier" => String.downcase(Helpers.field(rate, :carrier) || ""),
      "service" => Helpers.field(rate, :service) || "",
      "amount" => Helpers.parse_float(Helpers.field(rate, :amount))
    }
  end

  @impl true
  def void_label(opts \\ [], label_id) do
    request(opts, :post, "/refunds/", %{"transaction" => label_id, "async" => false})
    :ok
  end

  @impl true
  def track_package(opts \\ [], carrier, tracking_number) do
    c = String.downcase(carrier)

    res =
      request(
        opts,
        :get,
        "/tracks/#{URI.encode_www_form(c)}/#{URI.encode_www_form(tracking_number)}"
      )

    ts = res["tracking_status"] || %{}

    events =
      Enum.map(res["tracking_history"] || [], fn h ->
        loc_obj = h["location"] || %{}

        loc =
          [loc_obj["city"], loc_obj["state"], loc_obj["country"]]
          |> Enum.filter(&(is_binary(&1) and &1 != ""))
          |> Enum.join(", ")

        Helpers.compact(%{
          "timestamp" => h["status_date"] || "1970-01-01T00:00:00.000Z",
          "status" => map_status(h["status"]),
          "message" => h["status_details"] || "",
          "location" => if(loc != "", do: loc)
        })
      end)

    Helpers.compact(%{
      "carrier" => String.downcase(res["carrier"] || c),
      "trackingNumber" => res["tracking_number"] || tracking_number,
      "status" => map_status(ts["status"]),
      "estimatedDelivery" => res["eta"],
      "events" => events
    })
  end

  defp map_status(nil), do: "unknown"

  defp map_status(status) do
    case String.upcase(to_string(status)) do
      "PRE_TRANSIT" -> "pre_transit"
      "TRANSIT" -> "in_transit"
      "OUT_FOR_DELIVERY" -> "out_for_delivery"
      "DELIVERED" -> "delivered"
      "AVAILABLE_FOR_PICKUP" -> "available_for_pickup"
      "RETURNED" -> "return_to_sender"
      s when s in ~w(FAILURE CANCELLED ERROR) -> "failure"
      _ -> "unknown"
    end
  end
end
