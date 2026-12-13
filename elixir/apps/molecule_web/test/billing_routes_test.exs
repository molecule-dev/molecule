defmodule MoleculeWeb.BillingRoutesTest do
  use ExUnit.Case, async: true
  import Plug.Test
  import Plug.Conn, only: [assign: 3]

  alias MoleculeWeb.BillingRoutes

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/wave_c_part2.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published billing routes defineTiers, /tiers, /status, /checkout, /cancel and open-redirect guard",
       %{ref: ref} do
    tiers =
      BillingRoutes.define_tiers([
        %{id: "free", name: "Free", priceCents: 0, limits: %{"projects" => 1}},
        %{
          id: "pro",
          name: "Pro",
          priceCents: 1200,
          interval: "month",
          stripePriceId: "price_pro",
          limits: %{"projects" => 25}
        }
      ])

    assert [
             BillingRoutes.tier_at_least?(tiers, "pro", "free"),
             BillingRoutes.tier_at_least?(tiers, "free", "pro"),
             BillingRoutes.get_tier_by_id(tiers, "pro")[:name]
           ] == ref["billing"]["tierOrder"]

    provider = %{
      update_subscription: fn %{newProductId: p} ->
        %{"checkoutUrl" => "https://checkout.test/#{p}"}
      end,
      cancel_subscription: fn _ -> true end,
      create_portal_session: fn %{returnUrl: u} ->
        %{"url" => "https://portal.test/?ret=#{URI.encode_www_form(u)}"}
      end
    }

    opts = [
      tiers: tiers,
      provider: provider,
      env: %{"APP_ORIGIN" => "https://app.example.test"},
      resolve_user_id: fn conn -> conn.assigns[:uid] end
    ]

    c1 = conn(:get, "/tiers") |> BillingRoutes.call(opts)
    assert c1.status == 200
    assert length(Jason.decode!(c1.resp_body)["data"]) == 2

    c2 = conn(:get, "/status") |> BillingRoutes.call(opts)
    assert c2.status == 401
    assert Jason.decode!(c2.resp_body)["code"] == "auth.unauthorized"

    c3 =
      conn(:post, "/checkout")
      |> assign(:uid, "u1")
      |> Map.put(:body_params, %{"priceId" => "price_pro"})
      |> BillingRoutes.call(opts)

    assert c3.status == 200
    assert Jason.decode!(c3.resp_body)["checkoutUrl"] == "https://checkout.test/price_pro"

    c4 =
      conn(:post, "/checkout")
      |> assign(:uid, "u1")
      |> Map.put(:body_params, %{"priceId" => "price_bogus"})
      |> BillingRoutes.call(opts)

    assert c4.status == 400
    assert Jason.decode!(c4.resp_body)["code"] == "billing.unknownPriceId"

    c5 =
      conn(:post, "/portal")
      |> assign(:uid, "u1")
      |> Map.put(:body_params, %{"returnUrl" => "https://evil.test/phish"})
      |> BillingRoutes.call(opts)

    assert c5.status == 200
    assert Jason.decode!(c5.resp_body)["url"] =~ URI.encode_www_form("https://app.example.test")
    refute Jason.decode!(c5.resp_body)["url"] =~ "evil.test"
  end
end
