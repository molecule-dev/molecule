defmodule MoleculeWeb.BillingRoutes do
  @moduledoc "Tier definitions and Express/Plug-compatible billing HTTP endpoints (/tiers, /status, /checkout, /cancel, /portal)."
  import Plug.Conn

  def define_tiers(tiers) when is_list(tiers) do
    if tiers == [] do
      raise ArgumentError, "defineTiers: at least one tier is required."
    end

    seen =
      Enum.reduce(tiers, MapSet.new(), fn t, acc ->
        id = field(t, :id)

        if MapSet.member?(acc, id) do
          raise ArgumentError, ~s|defineTiers: duplicate tier id "#{id}".|
        end

        MapSet.put(acc, id)
      end)

    _ = seen
    by_id = Map.new(tiers, fn t -> {field(t, :id), t} end)
    index_by_id = tiers |> Enum.with_index() |> Map.new(fn {t, i} -> {field(t, :id), i} end)

    %{
      tiers: tiers,
      by_id: by_id,
      index_by_id: index_by_id
    }
  end

  def get_pricing_tiers(registry), do: registry.tiers
  def get_tier_by_id(registry, id), do: Map.get(registry.by_id, id)

  def require_tier(registry, id) do
    case Map.get(registry.by_id, id) do
      nil -> raise ArgumentError, ~s|defineTiers: unknown tier id "#{id}".|
      tier -> tier
    end
  end

  def tier_at_least?(registry, tier_id, min_id) do
    case {Map.get(registry.index_by_id, tier_id), Map.get(registry.index_by_id, min_id)} do
      {a, b} when is_integer(a) and is_integer(b) -> a >= b
      _ -> false
    end
  end

  def format_price(tier) do
    case field(tier, :priceDisplay) do
      s when is_binary(s) and s != "" ->
        s

      _ ->
        cents = field(tier, :priceCents) || 0
        interval = field(tier, :interval) || "month"

        if cents == 0 do
          "$0"
        else
          dollars =
            if rem(cents, 100) == 0,
              do: "$#{div(cents, 100)}",
              else: "$#{:erlang.float_to_binary(cents / 100, decimals: 2)}"

          suffix = if interval in ["year", "yearly", "yr"], do: "/yr", else: "/mo"
          dollars <> suffix
        end
    end
  end

  def call(conn, opts) do
    registry = opts[:tiers] || raise(ArgumentError, "BillingRoutes requires :tiers")
    path = "/" <> Enum.join(conn.path_info, "/")

    case {conn.method, path} do
      {"GET", "/tiers"} -> handle_tiers(conn, registry, opts)
      {"GET", "/status"} -> handle_status(conn, registry, opts)
      {"POST", "/checkout"} -> handle_checkout(conn, registry, opts)
      {"POST", "/cancel"} -> handle_cancel(conn, opts)
      {"POST", "/portal"} -> handle_portal(conn, opts)
      _ -> send_json(conn, 404, %{"code" => "not_found", "message" => "Not found."})
    end
  end

  defp handle_tiers(conn, registry, opts) do
    checkout_capable? = resolve_provider(opts) != nil

    entries =
      Enum.map(registry.tiers, fn t ->
        price_id = if checkout_capable?, do: field(t, :stripePriceId), else: nil

        %{
          "id" => field(t, :id),
          "name" => field(t, :name),
          "description" => field(t, :description),
          "priceDisplay" => format_price(t),
          "stripePriceId" => price_id,
          "limits" => field(t, :limits) || %{},
          "features" => field(t, :features) || []
        }
        |> Enum.reject(fn {k, v} -> k != "stripePriceId" and is_nil(v) end)
        |> Map.new()
      end)

    send_json(conn, 200, %{"data" => entries})
  end

  defp handle_status(conn, registry, opts) do
    with {:ok, user_id} <- require_user(conn, opts) do
      try do
        status =
          case opts[:resolve_status] do
            fun when is_function(fun, 1) ->
              fun.(user_id)

            _ ->
              user = if opts[:find_user], do: opts[:find_user].(user_id), else: %{}
              plan_key = field(user, :planKey)
              tier = (plan_key && get_tier_by_id(registry, plan_key)) || hd(registry.tiers)

              is_free =
                (field(tier, :priceCents) || 0) == 0 and is_nil(field(tier, :stripePriceId))

              %{
                "planKey" => field(tier, :id),
                "category" => field(tier, :category) || field(tier, :id),
                "name" => field(tier, :name),
                "limits" => field(tier, :limits) || %{},
                "isFree" => is_free
              }
          end

        send_json(conn, 200, status)
      rescue
        e ->
          handle_error(
            conn,
            e,
            502,
            "billing.statusFailed",
            "Could not load billing status. Try again later."
          )
      end
    end
  end

  defp handle_checkout(conn, registry, opts) do
    with {:ok, user_id} <- require_user(conn, opts) do
      price_id = field(conn.body_params, :priceId)
      known_ids = registry.tiers |> Enum.map(&field(&1, :stripePriceId)) |> Enum.reject(&is_nil/1)

      cond do
        not is_binary(price_id) or String.trim(price_id) == "" ->
          send_json(conn, 400, %{
            "code" => "billing.invalidPriceId",
            "message" => "Body must include a non-empty priceId."
          })

        price_id not in known_ids ->
          send_json(conn, 400, %{
            "code" => "billing.unknownPriceId",
            "message" => ~s|Unknown priceId "#{price_id}".|
          })

        true ->
          case resolve_provider(opts) do
            nil ->
              send_json(conn, 503, %{
                "code" => "billing.providerUnavailable",
                "message" => "Billing provider unavailable. Try again later."
              })

            provider ->
              try do
                res = provider.update_subscription.(%{userId: user_id, newProductId: price_id})

                cond do
                  is_binary(field(res, :checkoutUrl)) ->
                    send_json(conn, 200, %{"checkoutUrl" => field(res, :checkoutUrl)})

                  field(res, :updated) == true ->
                    send_json(conn, 200, %{
                      "updated" => true,
                      "subscription" => field(res, :subscription)
                    })

                  true ->
                    send_json(conn, 502, %{
                      "code" => "billing.checkoutFailed",
                      "message" => "Could not start checkout. Try again later."
                    })
                end
              rescue
                e ->
                  handle_error(
                    conn,
                    e,
                    502,
                    "billing.checkoutFailed",
                    "Could not start checkout. Try again later."
                  )
              end
          end
      end
    end
  end

  defp handle_cancel(conn, opts) do
    with {:ok, user_id} <- require_user(conn, opts) do
      case resolve_provider(opts) do
        nil ->
          send_json(conn, 503, %{
            "code" => "billing.providerUnavailable",
            "message" => "Billing provider unavailable. Try again later."
          })

        provider ->
          try do
            if provider.cancel_subscription.(%{userId: user_id}) do
              send_json(conn, 200, %{"canceled" => true})
            else
              send_json(conn, 400, %{
                "code" => "billing.cancelFailed",
                "message" => "No active subscription to cancel."
              })
            end
          rescue
            e ->
              handle_error(
                conn,
                e,
                502,
                "billing.cancelFailed",
                "Could not cancel subscription. Try again later."
              )
          end
      end
    end
  end

  defp handle_portal(conn, opts) do
    with {:ok, user_id} <- require_user(conn, opts) do
      case resolve_provider(opts) do
        nil ->
          send_json(conn, 503, %{
            "code" => "billing.providerUnavailable",
            "message" => "Billing provider unavailable. Try again later."
          })

        provider ->
          case Map.get(provider, :create_portal_session) do
            nil ->
              send_json(conn, 501, %{
                "code" => "billing.portalNotSupported",
                "message" =>
                  "The configured billing provider does not support customer-portal sessions."
              })

            create_portal ->
              env = opts[:env] || System.get_env()
              app_origin = Molecule.Payments.resolve_app_origin(env).appOrigin
              ret_path = field(conn.body_params, :returnPath)
              ret_url = field(conn.body_params, :returnUrl)

              safe_url =
                cond do
                  is_binary(ret_path) and String.starts_with?(ret_path, "/") and
                    not String.starts_with?(ret_path, "//") and
                      not String.contains?(ret_path, "\\") ->
                    app_origin <> ret_path

                  is_binary(ret_url) and same_origin?(ret_url, app_origin) ->
                    ret_url

                  true ->
                    app_origin
                end

              try do
                res = create_portal.(%{userId: user_id, returnUrl: safe_url})

                if is_map(res) and is_binary(field(res, :url)) do
                  send_json(conn, 200, %{"url" => field(res, :url)})
                else
                  send_json(conn, 502, %{
                    "code" => "billing.portalFailed",
                    "message" => "Could not create customer-portal session. Try again later."
                  })
                end
              rescue
                e ->
                  handle_error(
                    conn,
                    e,
                    502,
                    "billing.portalFailed",
                    "Could not create customer-portal session. Try again later."
                  )
              end
          end
      end
    end
  end

  defp same_origin?(url, app_origin) do
    u1 = URI.parse(url)
    u2 = URI.parse(app_origin)
    u1.scheme == u2.scheme and u1.host == u2.host and u1.port == u2.port
  end

  defp require_user(conn, opts) do
    user_id =
      case opts[:resolve_user_id] do
        fun when is_function(fun, 1) ->
          fun.(conn)

        _ ->
          get_in(conn.assigns, [:session, :user_id]) || get_in(conn.assigns, [:session, "userId"])
      end

    if is_binary(user_id) and user_id != "" do
      {:ok, user_id}
    else
      send_json(conn, 401, %{
        "code" => "auth.unauthorized",
        "message" => "Authentication required."
      })
    end
  end

  defp resolve_provider(opts) do
    opts[:provider] ||
      (opts[:provider_name] && Molecule.Bond.get("payments", opts[:provider_name])) ||
      Molecule.Bond.get("payments", "stripe") ||
      Molecule.Bond.get("payments")
  end

  defp handle_error(conn, err, fallback_status, fallback_code, fallback_msg) do
    if is_map(err) and Map.get(err, :error_key) == "config.notConfigured" do
      send_json(conn, Map.get(err, :status_code) || 503, %{
        "code" => "config.notConfigured",
        "message" => Exception.message(err)
      })
    else
      send_json(conn, fallback_status, %{"code" => fallback_code, "message" => fallback_msg})
    end
  end

  defp send_json(conn, status, body) do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(status, Jason.encode!(body))
  end

  defp field(map, key) when is_map(map), do: Map.get(map, key, Map.get(map, Atom.to_string(key)))
  defp field(_, _), do: nil
end
