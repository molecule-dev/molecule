defmodule MoleculeWeb.UserPaymentController do
  @moduledoc """
  User billing & payment endpoints:
  - `PATCH /api/users/:id/plan`
  - `GET` / `POST /api/users/:id/verify-payment/:provider`
  - `POST /api/users/:id/billing-portal/:provider`
  - `POST /api/users/payment-notification/:provider`
  """
  use Phoenix.Controller, formats: [:json]
  import Ecto.Query
  import Molecule.Database, only: [repo: 0]
  alias Molecule.{Accounts, Bond}
  alias Molecule.Accounts.User

  plug(:billing_limit when action in [:update_plan, :verify_payment, :billing_portal])

  defp billing_limit(conn, _) do
    key = if conn.assigns[:user], do: conn.assigns.user.id, else: "anon"
    Molecule.RateLimit.call(conn, key_prefix: "billing:", key: key, max: 10, window_ms: 900_000)
  end

  def update_plan(conn, _params) do
    user = conn.assigns.user
    plan_key = conn.body_params["planKey"]
    quantity = clamp_quantity(conn.body_params["quantity"])
    plans = plan_service()

    cond do
      not is_binary(plan_key) ->
        err(conn, 400, "planKeyRequired", "Plan key is required.")

      is_nil(plans) ->
        err(conn, 503, "billingNotConfigured", "Billing plan service is not configured.")

      true ->
        case find_plan(plans, plan_key) do
          nil ->
            err(conn, 400, "invalidPlanKey", "Invalid plan key.")

          plan ->
            if plan_free?(plan) do
              # Free downgrade preserves unexpired paid planKey while setting plan_auto_renews: false
              keep_until_expiry? =
                is_binary(user.plan_expires_at) and
                  match?({:ok, _dt, _}, DateTime.from_iso8601(user.plan_expires_at)) and
                  future?(user.plan_expires_at) and user.plan_key not in [nil, ""]

              changes =
                if keep_until_expiry?,
                  do: %{plan_auto_renews: false},
                  else: %{plan_key: plan_key, plan_auto_renews: false, plan_expires_at: nil}

              updated = user |> Ecto.Changeset.change(changes) |> repo().update!()
              invalidate_entitlements(user.id)
              json(conn, %{props: Accounts.public(updated)})
            else
              provider_key = plan[:platformKey] || plan["platformKey"] || "stripe"

              case Bond.get("payments", provider_key) do
                nil ->
                  err(
                    conn,
                    400,
                    "paidPlanRequiresPayment",
                    "Paid plan requires provider confirmation."
                  )

                {mod, opts} ->
                  execute_paid_plan_change(conn, user, mod, opts, plan, plan_key, quantity)
              end
            end
        end
    end
  end

  defp execute_paid_plan_change(conn, user, mod, opts, plan, plan_key, quantity) do
    cond do
      function_exported?(mod, :create_checkout, 2) ->
        case mod.create_checkout(opts, %{
               userId: user.id,
               email: user.email,
               productId: plan[:platformProductId] || plan["platformProductId"] || plan_key,
               quantity: quantity
             }) do
          {:ok, %{"url" => url}} when is_binary(url) ->
            conn |> put_status(201) |> json(%{checkoutUrl: url})

          {:ok, %{url: url}} when is_binary(url) ->
            conn |> put_status(201) |> json(%{checkoutUrl: url})

          {:error, reason} ->
            err(conn, 502, "planUpdateFailed", inspect(reason))
        end

      true ->
        err(conn, 400, "paidPlanRequiresPayment", "Paid plan requires provider confirmation.")
    end
  end

  def verify_payment(conn, %{"provider" => provider_key}) do
    user = conn.assigns.user
    records = payment_record_service()

    cond do
      is_nil(records) ->
        err(conn, 503, "paymentRecordsUnavailable", "Payment record service is not configured.")

      is_nil(Bond.get("payments", provider_key)) ->
        err(conn, 404, "paymentProviderNotFound", "Payment provider not configured.")

      true ->
        {mod, opts} = Bond.get("payments", provider_key)
        params = Map.merge(conn.query_params, conn.body_params)
        sub_id = params["subscriptionId"] || params["subscription_id"] || params["token"]
        receipt = params["receipt"]

        verify_result =
          cond do
            is_binary(sub_id) and sub_id != "" and
                function_exported?(mod, :verify_subscription, 2) ->
              mod.verify_subscription(opts, sub_id)

            is_binary(receipt) and receipt != "" and function_exported?(mod, :verify_receipt, 2) ->
              mod.verify_receipt(opts, receipt)

            true ->
              {:error,
               {400, "paymentVerificationParamsRequired",
                "Missing payment verification parameters."}}
          end

        case verify_result do
          {:ok, info} when is_map(info) ->
            tx_id = info["transactionId"] || info[:transactionId] || info["id"] || info[:id]

            if tx_id in [nil, ""] do
              err(
                conn,
                400,
                "missingTransactionId",
                "Verified payment did not include a transaction ID."
              )
            else
              claim_and_apply_plan(
                conn,
                user,
                provider_key,
                records,
                tx_id,
                info,
                params["planKey"]
              )
            end

          {:error, {status, key, msg}} ->
            err(conn, status, key, msg)

          {:error, reason} ->
            err(conn, 400, "paymentVerificationFailed", inspect(reason))
        end
    end
  end

  defp claim_and_apply_plan(conn, user, provider_key, records, tx_id, info, fallback_plan_key) do
    product_id = info["productId"] || info[:productId] || fallback_plan_key || ""

    store_res =
      records.store.(%{
        userId: user.id,
        platformKey: provider_key,
        transactionId: tx_id,
        productId: product_id,
        data: info
      })

    case store_res do
      :ok ->
        apply_verified_plan(conn, user, product_id, info)

      {:ok, _} ->
        apply_verified_plan(conn, user, product_id, info)

      {:error, :conflict} ->
        case records.find_by_transaction.(provider_key, tx_id) do
          %{userId: owner_id} when owner_id == user.id ->
            apply_verified_plan(conn, user, product_id, info)

          _ ->
            err(
              conn,
              403,
              "transactionAlreadyClaimed",
              "Transaction already claimed by another user."
            )
        end

      {:error, reason} ->
        err(conn, 500, "paymentVerificationFailed", inspect(reason))
    end
  end

  defp apply_verified_plan(conn, user, product_id, info) do
    plan_key =
      case plan_service() do
        nil -> product_id
        ps -> find_plan_key_by_product(ps, product_id) || product_id
      end

    expires_at = info["expiresAt"] || info[:expiresAt]
    auto_renews = Map.get(info, "autoRenews", Map.get(info, :autoRenews, true)) == true

    updated =
      user
      |> Ecto.Changeset.change(%{
        plan_key: plan_key,
        plan_expires_at: expires_at,
        plan_auto_renews: auto_renews
      })
      |> repo().update!()

    invalidate_entitlements(user.id)
    json(conn, %{props: Accounts.public(updated)})
  end

  def billing_portal(conn, %{"provider" => provider_key}) do
    user = conn.assigns.user

    case Bond.get("payments", provider_key) do
      nil ->
        err(conn, 404, "paymentProviderNotFound", "Payment provider not configured.")

      {mod, opts} ->
        if function_exported?(mod, :create_portal_session, 2) do
          return_url = resolve_return_url(conn.body_params["returnPath"])

          case mod.create_portal_session(opts, %{userId: user.id, returnUrl: return_url}) do
            {:ok, %{id: id, url: url}} ->
              json(conn, %{id: id, url: url})

            {:ok, %{"id" => id, "url" => url}} ->
              json(conn, %{id: id, url: url})

            {:error, :no_billing_account} ->
              err(conn, 404, "noBillingAccount", "No billing account found for this user.")

            {:error, reason} ->
              err(conn, 502, "billingPortalFailed", inspect(reason))
          end
        else
          err(
            conn,
            400,
            "portalNotSupported",
            "Billing portal is not supported by this provider."
          )
        end
    end
  end

  def payment_notification(conn, %{"provider" => provider_key}) do
    case Bond.get("payments", provider_key) do
      nil ->
        err(conn, 404, "paymentProviderNotFound", "Payment provider not configured.")

      {mod, opts} ->
        flow =
          if function_exported?(mod, :notification_flow, 0),
            do: mod.notification_flow(),
            else: :webhook

        case authorize_notification(conn, flow) do
          :ok ->
            process_notification(conn, provider_key, mod, opts, flow)

          {:error, status, key, msg} ->
            err(conn, status, key, msg)
        end
    end
  end

  defp authorize_notification(_conn, :webhook), do: :ok

  defp authorize_notification(conn, _s2s_flow) do
    if System.get_env("PAYMENT_NOTIFICATION_REQUIRE_SECRET") == "false" do
      :ok
    else
      expected = System.get_env("PAYMENT_NOTIFICATION_SECRET")

      if expected in [nil, ""] do
        {:error, 503, "paymentNotificationSecretNotConfigured",
         "Payment notification secret is not configured."}
      else
        provided =
          List.first(get_req_header(conn, "x-payment-notification-secret")) ||
            conn.query_params["secret"]

        if is_binary(provided) and byte_size(provided) == byte_size(expected) and
             Plug.Crypto.secure_compare(provided, expected) do
          :ok
        else
          {:error, 403, "invalidNotificationSecret", "Invalid payment notification secret."}
        end
      end
    end
  end

  defp process_notification(conn, provider_key, mod, opts, :webhook) do
    raw = conn.private[:raw_body] || Jason.encode!(conn.body_params)

    sig =
      List.first(get_req_header(conn, "stripe-signature")) ||
        List.first(get_req_header(conn, "x-signature")) || ""

    if function_exported?(mod, :parse_webhook_event, 3) do
      case mod.parse_webhook_event(opts, raw, sig) do
        {:ok, event} ->
          apply_webhook_event(provider_key, event)
          send_resp(conn, 200, "OK")

        {:error, _} ->
          err(conn, 400, "invalidWebhook", "Invalid webhook signature or payload.")
      end
    else
      send_resp(conn, 200, "OK")
    end
  end

  defp process_notification(conn, provider_key, mod, opts, _s2s) do
    if function_exported?(mod, :parse_notification, 2) do
      case mod.parse_notification(opts, conn.body_params) do
        {:ok, notif} ->
          apply_webhook_event(provider_key, notif)
          send_resp(conn, 200, "OK")

        {:error, _} ->
          err(conn, 400, "invalidNotification", "Invalid payment notification.")
      end
    else
      send_resp(conn, 200, "OK")
    end
  end

  defp apply_webhook_event(provider_key, event) when is_map(event) do
    records = payment_record_service()
    sub = event["subscription"] || event[:subscription] || event
    tx_id = sub["transactionId"] || sub[:transactionId] || event["transactionId"]
    cust_id = sub["customerId"] || sub[:customerId]
    status = to_string(sub["status"] || sub[:status] || "")
    ev_type = to_string(event["type"] || event[:type] || "")

    user_id =
      cond do
        is_nil(records) ->
          nil

        is_binary(tx_id) and tx_id != "" and is_function(records[:find_by_transaction], 2) ->
          case records.find_by_transaction.(provider_key, tx_id) do
            %{userId: uid} -> uid
            _ -> nil
          end

        is_binary(cust_id) and cust_id != "" and is_function(records[:find_by_customer_data], 3) ->
          case records.find_by_customer_data.(provider_key, "customerId", cust_id) do
            %{userId: uid} -> uid
            _ -> nil
          end

        true ->
          nil
      end

    if is_binary(user_id) do
      case repo().get(User, user_id) do
        nil ->
          :ok

        user ->
          cond do
            String.contains?(ev_type, "cancel") or String.contains?(ev_type, "deleted") or
                status == "canceled" ->
              repo().update_all(from(u in User, where: u.id == ^user.id),
                set: [plan_auto_renews: false]
              )

              invalidate_entitlements(user.id)

            # Only active/trialing grant entitlement (never past_due/unpaid/incomplete)
            status in ["active", "trialing"] ->
              expires = sub["expiresAt"] || sub[:expiresAt]
              auto_renews = Map.get(sub, "autoRenews", Map.get(sub, :autoRenews, true)) == true

              repo().update_all(from(u in User, where: u.id == ^user.id),
                set: [plan_expires_at: expires, plan_auto_renews: auto_renews]
              )

              invalidate_entitlements(user.id)

            true ->
              :ok
          end
      end
    end
  end

  defp plan_service, do: Bond.get("plans")
  defp payment_record_service, do: Bond.get("payment-records")

  defp find_plan(%{find_plan: f}, key) when is_function(f, 1), do: f.(key)
  defp find_plan(plans, key) when is_map(plans), do: Map.get(plans, key)

  defp find_plan_key_by_product(%{find_by_product_id: f}, pid) when is_function(f, 1) do
    case f.(pid) do
      %{planKey: k} -> k
      %{"planKey" => k} -> k
      _ -> nil
    end
  end

  defp find_plan_key_by_product(_, _), do: nil

  defp plan_free?(plan) do
    key = plan[:planKey] || plan["planKey"] || ""
    price = plan[:price] || plan["price"] || 0
    key == "" or price == 0
  end

  defp clamp_quantity(q) when is_integer(q), do: q |> max(1) |> min(1000)
  defp clamp_quantity(_), do: 1

  defp future?(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> DateTime.compare(dt, DateTime.utc_now()) == :gt
      _ -> false
    end
  end

  defp resolve_return_url(path) do
    origin = System.get_env("APP_ORIGIN") || System.get_env("SITE_ORIGIN") || ""

    safe =
      case path do
        "/" <> rest = p -> if String.starts_with?(rest, "/"), do: "", else: p
        _ -> ""
      end

    origin <> safe
  end

  defp invalidate_entitlements(user_id) do
    if Code.ensure_loaded?(Molecule.Entitlements) and
         function_exported?(Molecule.Entitlements, :invalidate_cached_plan_key, 1) do
      Molecule.Entitlements.invalidate_cached_plan_key(user_id)
    end
  rescue
    _ -> :ok
  end

  defp err(conn, status, reason, message) do
    conn |> put_status(status) |> json(%{error: message, errorKey: "user.error." <> reason})
  end
end
