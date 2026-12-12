defmodule Molecule.PaymentsBillingTest do
  use ExUnit.Case, async: true

  alias Molecule.Payments.{Apple, Capture, Google, PayPal, RevenueCat, Stripe}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/wave_c_part2.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  test "published Apple payments status descriptions, subscription normalization and verifyReceipt",
       %{ref: ref} do
    a = ref["apple"]
    assert Enum.map([0, 21_004, 21_007], &Apple.describe_apple_status/1) == a["appleStatuses"]
    latest = Apple.get_latest_subscription(a["appleResp"])
    assert latest == a["appleLatest"]
    norm = Apple.normalize_subscription(latest, a["appleResp"])
    assert norm["provider"] == a["appleNorm"]["provider"]
    assert norm["subscriptionId"] == a["appleNorm"]["subscriptionId"]
    assert norm["productId"] == a["appleNorm"]["productId"]
    assert norm["status"] == a["appleNorm"]["status"]
    assert norm["willRenew"] == a["appleNorm"]["willRenew"]

    plug = fn conn ->
      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(a["appleResp"]))
    end

    verified =
      Apple.verify_receipt(
        [shared_secret: "apple-sec", bundle_id: "com.example.app", plug: plug],
        "b64-rcpt",
        "pro_monthly"
      )

    assert verified["transactionId"] == "orig-1"
    assert verified["productId"] == "pro_monthly"
    assert verified["autoRenews"] == true
  end

  test "published Payments Capture in-memory checkout, verifySubscription and signed webhooks", %{
    ref: ref
  } do
    c = ref["capture"]
    {:ok, pid} = Capture.start_link(auto_complete_checkout: true)

    up =
      Capture.update_subscription(pid, %{userId: "u-1", newProductId: "price_pro", quantity: 2})

    assert up["checkoutUrl"] =~ "provider=stripe"
    snap = Capture.get_captured(pid)
    sub_id = hd(snap["subscriptions"])["id"]
    assert sub_id == c["subId"]

    verified = Capture.verify_subscription(pid, sub_id)
    assert verified["productId"] == c["verified"]["productId"]
    assert verified["transactionId"] == c["verified"]["transactionId"]
    assert verified["autoRenews"] == c["verified"]["autoRenews"]

    wh_req =
      Capture.build_webhook_request(pid, %{
        type: "customer.subscription.updated",
        subscriptionId: sub_id
      })

    wh_ev =
      Capture.handle_webhook_event(pid, %{headers: wh_req["headers"], rawBody: wh_req["body"]})

    assert wh_ev["type"] == "renewed"
    assert wh_ev["transactionId"] == sub_id

    assert_raise Capture.PaymentsCaptureError, fn ->
      Capture.verify_receipt(pid, "r", "p")
    end
  end

  test "published Google Play billing normalization, verifyPurchase and RTDN parsing", %{ref: ref} do
    g = ref["google"]
    assert Google.is_subscription_active?(g["googleSub"]) == g["googleActive"]
    norm = Google.normalize_subscription(g["googleSub"], "pro_monthly")
    assert norm["provider"] == g["googleNorm"]["provider"]
    assert norm["status"] == g["googleNorm"]["status"]
    assert norm["productId"] == g["googleNorm"]["productId"]
    assert norm["willRenew"] == g["googleNorm"]["willRenew"]

    plug = fn conn ->
      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(g["googleSub"]))
    end

    opts = [access_token: "g-at", package_name: "com.example.app", plug: plug]
    purchased = Google.verify_purchase(opts, "ptok-1", "pro_monthly")
    assert purchased["transactionId"] == "GPA.1234"
    assert purchased["autoRenews"] == true
    assert is_binary(purchased["data"]["customerId"])

    rtdn_data =
      Base.encode64(
        Jason.encode!(%{
          "packageName" => "com.example.app",
          "voidedPurchaseNotification" => %{"orderId" => "GPA.99", "purchaseToken" => "ptok-1"}
        })
      )

    assert %{"transactionId" => "GPA.99", "type" => "refund"} =
             Google.parse_notification(opts, %{"message" => %{"data" => rtdn_data}})
  end

  test "published PayPal OAuth2 token, status mapping and verifySubscription", %{ref: ref} do
    pp = ref["paypal"]

    assert Enum.map(
             ["APPROVAL_PENDING", "ACTIVE", "SUSPENDED", "CANCELLED", "EXPIRED"],
             &PayPal.normalize_subscription_status/1
           ) ==
             pp["ppStatusMap"]

    norm = PayPal.normalize_subscription(pp["ppSub"])
    assert norm["status"] == pp["ppNorm"]["status"]
    assert norm["subscriptionId"] == pp["ppNorm"]["subscriptionId"]
    assert norm["willRenew"] == pp["ppNorm"]["willRenew"]

    PayPal.clear_token_cache()

    plug = fn conn ->
      body =
        cond do
          String.contains?(conn.request_path, "/v1/oauth2/token") ->
            %{"access_token" => "pp-tok", "expires_in" => 3600}

          String.contains?(conn.request_path, "/v1/billing/subscriptions/I-SUB123") ->
            pp["ppSub"]

          String.contains?(conn.request_path, "/v1/billing/plans/P-PLAN1") ->
            %{"id" => "P-PLAN1", "product_id" => "PROD-1"}

          true ->
            %{}
        end

      conn
      |> Plug.Conn.put_resp_content_type("application/json")
      |> Plug.Conn.send_resp(200, Jason.encode!(body))
    end

    ver =
      PayPal.verify_subscription(
        [client_id: "pp-id", client_secret: "pp-secret", plug: plug, instance_key: :pp_test],
        "I-SUB123"
      )

    assert ver["productId"] == pp["ppVerify"]["productId"]
    assert ver["priceId"] == pp["ppVerify"]["priceId"]
    assert ver["transactionId"] == pp["ppVerify"]["transactionId"]
    assert ver["autoRenews"] == pp["ppVerify"]["autoRenews"]
    assert ver["data"] == pp["ppVerify"]["data"]
  end

  test "published RevenueCat subscriber lookup, normalization and HMAC webhook parsing", %{
    ref: ref
  } do
    rc = ref["revenuecat"]
    found = RevenueCat.find_subscription(rc["rcSubscriber"], "pro")
    assert found.productId == rc["rcFoundProduct"]

    norm =
      RevenueCat.normalize_subscription(
        "pro_annual",
        rc["rcSubscriber"]["subscriptions"]["pro_annual"]
      )

    assert norm["status"] == rc["rcNorm"]["status"]
    assert norm["subscriptionId"] == rc["rcNorm"]["subscriptionId"]
    assert norm["willRenew"] == rc["rcNorm"]["willRenew"]

    ev =
      RevenueCat.parse_webhook_event(
        [webhook_signing_secret: rc["rcSecret"], now_ms: rc["rcNowSec"] * 1000],
        %{"x-revenuecat-webhook-signature" => rc["rcSig"]},
        rc["rcBody"]
      )

    assert rc["rcAuthOk"] == true
    assert ev == rc["rcWhEv"]
  end

  test "published Stripe subscription normalization, webhook signing, off-session charge and Connect",
       %{ref: ref} do
    s = ref["stripe"]

    assert Enum.map(
             [
               "active",
               "canceled",
               "incomplete",
               "incomplete_expired",
               "past_due",
               "unpaid",
               "paused",
               "trialing"
             ],
             &Stripe.normalize_subscription_status/1
           ) == s["stripeStatusMap"]

    norm = Stripe.normalize_subscription(s["stripeSub"])
    assert norm["provider"] == s["stripeNorm"]["provider"]
    assert norm["subscriptionId"] == s["stripeNorm"]["subscriptionId"]
    assert norm["productId"] == s["stripeNorm"]["productId"]
    assert norm["status"] == s["stripeNorm"]["status"]
    assert norm["willRenew"] == s["stripeNorm"]["willRenew"]

    plug = fn conn ->
      cond do
        conn.request_path == "/v1/subscriptions/sub_123" ->
          conn
          |> Plug.Conn.put_resp_content_type("application/json")
          |> Plug.Conn.send_resp(200, Jason.encode!(s["stripeSub"]))

        conn.request_path == "/v1/accounts/acct_1" ->
          conn
          |> Plug.Conn.put_resp_content_type("application/json")
          |> Plug.Conn.send_resp(
            200,
            Jason.encode!(%{
              "id" => "acct_1",
              "charges_enabled" => true,
              "payouts_enabled" => false,
              "type" => "express",
              "requirements" => %{"currently_due" => ["external_account"]}
            })
          )

        true ->
          Plug.Conn.send_resp(conn, 404, "{}")
      end
    end

    ver = Stripe.verify_subscription([secret_key: "sk_test_1", plug: plug], "sub_123")
    assert ver["productId"] == "prod_pro"
    assert ver["priceId"] == "price_pro"
    assert ver["autoRenews"] == true

    acct = Stripe.get_account_status([secret_key: "sk_test_1", plug: plug], "acct_1")

    assert acct == %{
             "id" => "acct_1",
             "chargesEnabled" => true,
             "payoutsEnabled" => false,
             "requirementsCurrent" => false,
             "type" => "express",
             "currentlyDue" => ["external_account"]
           }

    raw =
      Jason.encode!(%{
        "id" => "evt_1",
        "type" => "account.updated",
        "data" => %{"object" => %{"id" => "acct_1"}}
      })

    sig = Molecule.Payments.Helpers.sign_stripe_webhook(raw, "whsec_conn")

    ev =
      Stripe.process_connect_webhook(
        [connect_webhook_secret: "whsec_conn"],
        %{"stripe-signature" => sig, "stripe-account" => "acct_1"},
        raw
      )

    assert ev["type"] == "account.updated"
    assert ev["accountId"] == "acct_1"
  end
end
