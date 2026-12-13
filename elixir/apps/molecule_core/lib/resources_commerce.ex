defmodule Molecule.Resources.Booking do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-booking`.
  Manages resource time-slot availability, overlap detection, strict status
  transitions (`pending -> confirmed/cancelled`, `confirmed -> completed/cancelled/no-show`),
  and rescheduling.
  """
  alias Molecule.Resources.Store

  @statuses ~w(pending confirmed cancelled completed no-show)
  @transitions %{
    "pending" => ["confirmed", "cancelled"],
    "confirmed" => ["cancelled", "completed", "no-show"],
    "cancelled" => [],
    "completed" => [],
    "no-show" => []
  }

  def statuses, do: @statuses
  def status_transitions, do: @transitions

  def compute_end_time(start_iso, duration_min)
      when is_binary(start_iso) and is_integer(duration_min) do
    {:ok, dt, _} = DateTime.from_iso8601(start_iso)
    DateTime.add(dt, duration_min * 60, :second) |> DateTime.to_iso8601()
  end

  def generate_time_slots(date_str, duration_min \\ 60, existing \\ []) do
    d = Date.from_iso8601!(String.slice(date_str, 0, 10))
    active = Enum.reject(existing, &(&1["status"] == "cancelled"))

    for hour <- 8..19 do
      {:ok, st} = DateTime.new(d, Time.new!(hour, 0, 0), "Etc/UTC")
      et = DateTime.add(st, duration_min * 60, :second)
      st_iso = DateTime.to_iso8601(st)
      et_iso = DateTime.to_iso8601(et)

      overlap? =
        Enum.any?(active, fn b ->
          b["startTime"] < et_iso and b["endTime"] > st_iso
        end)

      %{"startTime" => st_iso, "endTime" => et_iso, "available" => not overlap?}
    end
  end

  def book(store, user_id, input) do
    dur = input["duration"]
    if not is_integer(dur) or dur < 1 or dur > 525_600, do: {:error, :invalid_duration}
    st = input["startTime"]
    et = compute_end_time(st, dur)

    overlap? =
      store
      |> Store.list(:bookings)
      |> Enum.any?(fn b ->
        b["resourceType"] == input["resourceType"] and
          b["resourceId"] == input["resourceId"] and
          b["status"] != "cancelled" and
          b["startTime"] < et and b["endTime"] > st
      end)

    if overlap? do
      {:error, :conflict}
    else
      now = Store.now_iso()

      row =
        Store.put(store, :bookings, %{
          "id" => Store.uuid(),
          "userId" => user_id,
          "resourceType" => input["resourceType"],
          "resourceId" => input["resourceId"],
          "status" => "pending",
          "startTime" => st,
          "endTime" => et,
          "duration" => dur,
          "notes" => input["notes"],
          "metadata" => input["metadata"] || %{},
          "createdAt" => now,
          "updatedAt" => now
        })

      {:ok, row}
    end
  end

  def transition(store, id, user_id, target_status, meta_patch \\ %{}) do
    b = Store.list(store, :bookings) |> Enum.find(&(&1["id"] == id))

    cond do
      b == nil ->
        {:error, :not_found}

      b["userId"] != user_id ->
        {:error, :forbidden}

      target_status not in Map.get(@transitions, b["status"], []) ->
        {:error, :invalid_transition}

      true ->
        u =
          Store.update(store, :bookings, &(&1["id"] == id), fn r ->
            %{
              r
              | "status" => target_status,
                "metadata" => Map.merge(r["metadata"] || %{}, meta_patch),
                "updatedAt" => Store.now_iso()
            }
          end)

        {:ok, u}
    end
  end
end

defmodule Molecule.Resources.Cart do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-cart`.
  Shopping cart with exact cent arithmetic, item merging on `(productId, variantId)`,
  percentage/fixed coupon discounts clamped to subtotal, and summary projection.
  """
  alias Molecule.Resources.Store

  def compute_subtotal(items) when is_list(items) do
    cents =
      Enum.reduce(items, 0, fn item, acc ->
        price_cents = round((item["price"] || 0) * 100)
        acc + price_cents * (item["quantity"] || 1)
      end)

    Float.round(cents / 100.0, 2)
  end

  def compute_discount(_subtotal, nil), do: 0.0

  def compute_discount(subtotal, %{"type" => "percentage", "value" => pct}) do
    sub_cents = round(subtotal * 100)
    disc_cents = round(sub_cents * (pct / 100.0))
    Float.round(min(sub_cents, max(0, disc_cents)) / 100.0, 2)
  end

  def compute_discount(subtotal, %{"type" => "fixed", "value" => amt}) do
    sub_cents = round(subtotal * 100)
    disc_cents = round(amt * 100)
    Float.round(min(sub_cents, max(0, disc_cents)) / 100.0, 2)
  end

  def compute_tax(_subtotal, _discount), do: 0.0

  def assemble_cart(cart_row, items) do
    subtotal = compute_subtotal(items)
    discount = compute_discount(subtotal, cart_row["coupon"])
    tax = compute_tax(subtotal, discount)
    total = Float.round(max(0.0, subtotal - discount + tax), 2)
    item_count = Enum.reduce(items, 0, &(&1["quantity"] + &2))

    %{
      "id" => cart_row["id"],
      "userId" => cart_row["userId"],
      "items" => items,
      "coupon" => cart_row["coupon"],
      "subtotal" => subtotal,
      "discount" => discount,
      "tax" => tax,
      "total" => total,
      "itemCount" => item_count
    }
  end

  def add_item(store, user_id, item) do
    cart =
      case Store.list(store, :carts) |> Enum.find(&(&1["userId"] == user_id)) do
        nil ->
          Store.put(store, :carts, %{"id" => Store.uuid(), "userId" => user_id, "coupon" => nil})

        c ->
          c
      end

    existing =
      Store.list(store, :cart_items)
      |> Enum.find(
        &(&1["cartId"] == cart["id"] and &1["productId"] == item["productId"] and
            &1["variantId"] == item["variantId"])
      )

    if existing do
      Store.update(
        store,
        :cart_items,
        &(&1["id"] == existing["id"]),
        &Map.update!(&1, "quantity", fn q -> q + (item["quantity"] || 1) end)
      )
    else
      Store.put(store, :cart_items, %{
        "id" => Store.uuid(),
        "cartId" => cart["id"],
        "productId" => item["productId"],
        "variantId" => item["variantId"],
        "name" => item["name"],
        "price" => Float.round((item["price"] || 0) * 1.0, 2),
        "quantity" => item["quantity"] || 1,
        "image" => item["image"],
        "metadata" => item["metadata"]
      })
    end

    items = Store.list(store, :cart_items) |> Enum.filter(&(&1["cartId"] == cart["id"]))
    assemble_cart(cart, items)
  end
end

defmodule Molecule.Resources.EventType do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-event-type`.
  Scheduling event types, weekly availability rules, and deterministic UTC slot generation.
  """

  @location_kinds ~w(video phone in_person custom)
  def location_kinds, do: @location_kinds

  def generate_slots(opts) when is_map(opts) do
    date_str = opts["date"]
    duration = opts["durationMinutes"] || 30
    buf_before = opts["bufferBeforeMinutes"] || 0
    buf_after = opts["bufferAfterMinutes"] || 0
    rules = opts["rules"] || []

    d = Date.from_iso8601!(date_str)
    # Date.day_of_week/1 returns 1=Mon..7=Sun; JS getUTCDay() is 0=Sun..6=Sat
    dow = rem(Date.day_of_week(d), 7)
    stride = duration + buf_before + buf_after

    rules
    |> Enum.filter(&(&1["day_of_week"] == dow))
    |> Enum.flat_map(fn r ->
      step_slots(d, r["start_minute"], r["end_minute"], duration, stride, [])
    end)
  end

  defp step_slots(d, cursor, end_min, duration, stride, acc) when cursor + stride <= end_min do
    {:ok, base} = DateTime.new(d, ~T[00:00:00], "Etc/UTC")
    st = DateTime.add(base, cursor * 60, :second)
    et = DateTime.add(st, duration * 60, :second)

    slot = %{
      "start" => DateTime.to_iso8601(st),
      "end" => DateTime.to_iso8601(et),
      "available" => true
    }

    step_slots(d, cursor + stride, end_min, duration, stride, acc ++ [slot])
  end

  defp step_slots(_, _, _, _, _, acc), do: acc
end

defmodule Molecule.Resources.Inventory do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-inventory`.
  Tracks stock totals, reservations, releases, confirmations, movements, and low-stock alerts.
  """
  alias Molecule.Resources.Store

  def to_stock_info(row) do
    avail = max(0, row["total"] - row["reserved"])

    %{
      "productId" => row["productId"],
      "variantId" => row["variantId"],
      "total" => row["total"],
      "reserved" => row["reserved"],
      "available" => avail,
      "lowStockThreshold" => row["lowStockThreshold"],
      "isLowStock" => avail <= row["lowStockThreshold"]
    }
  end

  def update_stock(store, product_id, adj) do
    vid = adj["variantId"]
    qty = adj["quantity"]
    type = adj["type"]

    existing =
      Store.list(store, :inventory_stock)
      |> Enum.find(&(&1["productId"] == product_id and &1["variantId"] == vid)) ||
        %{
          "id" => Store.uuid(),
          "productId" => product_id,
          "variantId" => vid,
          "total" => 0,
          "reserved" => 0,
          "lowStockThreshold" => 10
        }

    next_total =
      case type do
        "add" ->
          {:ok, existing["total"] + qty}

        "remove" ->
          if existing["total"] - qty < existing["reserved"],
            do: {:error, :insufficient_stock},
            else: {:ok, existing["total"] - qty}

        "set" ->
          if qty < existing["reserved"], do: {:error, :insufficient_stock_set}, else: {:ok, qty}

        _ ->
          {:error, :invalid_adjustment}
      end

    case next_total do
      {:error, e} ->
        {:error, e}

      {:ok, nt} ->
        updated = %{existing | "total" => nt}
        Store.upsert(store, :inventory_stock, &(&1["id"] == updated["id"]), updated)
        {:ok, to_stock_info(updated)}
    end
  end

  def reserve(store, product_id, input) do
    vid = input["variantId"]
    qty = input["quantity"]

    stock =
      Store.list(store, :inventory_stock)
      |> Enum.find(&(&1["productId"] == product_id and &1["variantId"] == vid))

    cond do
      stock == nil ->
        {:error, :stock_not_found}

      stock["total"] - stock["reserved"] < qty ->
        {:error, :insufficient_available}

      true ->
        Store.update(
          store,
          :inventory_stock,
          &(&1["id"] == stock["id"]),
          &Map.update!(&1, "reserved", fn r -> r + qty end)
        )

        res =
          Store.put(store, :inventory_reservations, %{
            "id" => Store.uuid(),
            "productId" => product_id,
            "variantId" => vid,
            "quantity" => qty,
            "orderId" => input["orderId"],
            "userId" => input["userId"],
            "createdAt" => Store.now_iso()
          })

        {:ok, res}
    end
  end

  def confirm(store, reservation_id) do
    res = Store.list(store, :inventory_reservations) |> Enum.find(&(&1["id"] == reservation_id))

    if res == nil do
      {:error, :not_found}
    else
      Store.update(
        store,
        :inventory_stock,
        &(&1["productId"] == res["productId"] and &1["variantId"] == res["variantId"]),
        fn s ->
          nr = max(0, s["reserved"] - res["quantity"])
          nt = max(nr, s["total"] - res["quantity"])
          %{s | "reserved" => nr, "total" => nt}
        end
      )

      Store.delete(store, :inventory_reservations, &(&1["id"] == reservation_id))
      :ok
    end
  end
end

defmodule Molecule.Resources.Invoice do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-invoice`.
  Exact cent arithmetic for line items, tax totals, invoice numbering (`INV-YYYY-0001`),
  and partial/full payment recording.
  """
  alias Molecule.Resources.Store

  @statuses ~w(draft sent partial paid overdue void)
  def statuses, do: @statuses

  def compute_totals(items, tax_rate \\ 0) when is_list(items) do
    sub_cents =
      Enum.reduce(items, 0, fn item, acc ->
        qty = item["quantity"] || 0
        price = item["unit_price"] || 0
        acc + round(qty * price * 100)
      end)

    tax_cents = round(sub_cents * (tax_rate / 100.0))
    total_cents = sub_cents + tax_cents

    %{
      "subtotal" => Float.round(sub_cents / 100.0, 2),
      "tax_amount" => Float.round(tax_cents / 100.0, 2),
      "total" => Float.round(total_cents / 100.0, 2)
    }
  end

  def create_invoice(store, user_id, input) do
    totals = compute_totals(input["items"], input["tax_rate"] || 0)
    year = Date.utc_today().year
    seq = (Store.list(store, :invoices) |> Enum.count(&(&1["user_id"] == user_id))) + 1
    number = "INV-#{year}-#{String.pad_leading(Integer.to_string(seq), 4, "0")}"
    now = Store.now_iso()

    Store.put(store, :invoices, %{
      "id" => Store.uuid(),
      "user_id" => user_id,
      "client_id" => input["client_id"],
      "number" => number,
      "status" => "draft",
      "items" => input["items"],
      "subtotal" => totals["subtotal"],
      "tax_rate" => input["tax_rate"] || 0,
      "tax_amount" => totals["tax_amount"],
      "total" => totals["total"],
      "amount_paid" => 0.0,
      "currency" => input["currency"] || "USD",
      "issue_date" => Date.to_iso8601(Date.utc_today()),
      "due_date" => input["due_date"],
      "paid_at" => nil,
      "notes" => input["notes"],
      "created_at" => now,
      "updated_at" => now
    })
  end

  def record_payment(store, user_id, id, amount) when is_number(amount) and amount > 0 do
    Store.update(store, :invoices, &(&1["id"] == id and &1["user_id"] == user_id), fn inv ->
      new_paid = Float.round(inv["amount_paid"] + amount, 2)
      paid? = round(new_paid * 100) >= round(inv["total"] * 100)

      %{
        inv
        | "amount_paid" => new_paid,
          "status" => if(paid?, do: "paid", else: "partial"),
          "paid_at" => if(paid?, do: inv["paid_at"] || Store.now_iso(), else: inv["paid_at"]),
          "updated_at" => Store.now_iso()
      }
    end)
  end
end

defmodule Molecule.Resources.Order do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-order`.
  Order lifecycle state machine with buyer/merchant authorization boundaries,
  cent-accurate totals, ordered line items, and event audit history.
  """
  alias Molecule.Resources.Store

  @statuses ~w(pending confirmed processing shipped delivered cancelled refunded)
  @transitions %{
    "pending" => ["confirmed", "cancelled"],
    "confirmed" => ["processing", "cancelled"],
    "processing" => ["shipped", "cancelled"],
    "shipped" => ["delivered"],
    "delivered" => ["refunded"],
    "cancelled" => [],
    "refunded" => []
  }
  @buyer_allowed %{
    "pending" => ["cancelled"],
    "confirmed" => [],
    "processing" => [],
    "shipped" => [],
    "delivered" => [],
    "cancelled" => [],
    "refunded" => []
  }

  def statuses, do: @statuses
  def status_transitions, do: @transitions
  def buyer_allowed_transitions, do: @buyer_allowed

  def compute_subtotal(items) do
    cents =
      Enum.reduce(items, 0, fn i, acc ->
        acc + round((i["price"] || 0) * 100) * (i["quantity"] || 1)
      end)

    Float.round(cents / 100.0, 2)
  end

  def create_order(store, user_id, input) do
    items = input["items"] || []
    sub = compute_subtotal(items)
    disc = input["discount"] || 0.0
    tax = input["tax"] || 0.0
    ship = input["shipping"] || 0.0
    total = Float.round(sub - disc + tax + ship, 2)
    now = Store.now_iso()
    oid = Store.uuid()

    indexed_items =
      items
      |> Enum.with_index()
      |> Enum.map(fn {it, idx} ->
        Map.merge(it, %{"id" => Store.uuid(), "orderId" => oid, "position" => idx})
      end)

    order =
      Store.put(store, :orders, %{
        "id" => oid,
        "userId" => user_id,
        "status" => "pending",
        "subtotal" => sub,
        "discount" => disc,
        "tax" => tax,
        "shipping" => ship,
        "total" => total,
        "items" => indexed_items,
        "createdAt" => now,
        "updatedAt" => now
      })

    Store.put(store, :order_events, %{
      "id" => Store.uuid(),
      "orderId" => oid,
      "status" => "pending",
      "createdAt" => now
    })

    order
  end

  def update_status(store, order_id, next_status, opts \\ []) do
    order = Store.list(store, :orders) |> Enum.find(&(&1["id"] == order_id))

    cond do
      order == nil ->
        {:error, :not_found}

      next_status not in Map.get(@transitions, order["status"], []) ->
        {:error, :invalid_transition}

      opts[:merchant] != true and next_status not in Map.get(@buyer_allowed, order["status"], []) ->
        {:error, :merchant_forbidden}

      true ->
        now = Store.now_iso()

        updated =
          Store.update(
            store,
            :orders,
            &(&1["id"] == order_id),
            &%{&1 | "status" => next_status, "updatedAt" => now}
          )

        Store.put(store, :order_events, %{
          "id" => Store.uuid(),
          "orderId" => order_id,
          "status" => next_status,
          "createdAt" => now
        })

        {:ok, updated}
    end
  end
end

defmodule Molecule.Resources.Payment do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-payment`.
  Subscription plan catalog (`plans`, `planService`) and replay-guarded payment
  record persistence (`PaymentRecordConflictError`).
  """
  alias Molecule.Resources.Store

  defmodule ConflictError do
    defexception [:message, :platform_key, :transaction_id]
  end

  @default_plans %{
    "" => %{"planKey" => "", "alias" => "free", "title" => "Free", "period" => "", "price" => ""},
    "stripeMonthly" => %{
      "planKey" => "stripeMonthly",
      "alias" => "pro",
      "period" => "month",
      "price" => "$5",
      "platformKey" => "stripe"
    },
    "stripeYearly" => %{
      "planKey" => "stripeYearly",
      "alias" => "pro",
      "period" => "year",
      "price" => "$55",
      "platformKey" => "stripe"
    },
    "appleMonthly" => %{
      "planKey" => "appleMonthly",
      "alias" => "pro",
      "period" => "month",
      "price" => "$5.99",
      "platformKey" => "apple"
    },
    "appleYearly" => %{
      "planKey" => "appleYearly",
      "alias" => "pro",
      "period" => "year",
      "price" => "$64.99",
      "platformKey" => "apple"
    },
    "googleMonthly" => %{
      "planKey" => "googleMonthly",
      "alias" => "pro",
      "period" => "month",
      "price" => "$5.99",
      "platformKey" => "google"
    },
    "googleYearly" => %{
      "planKey" => "googleYearly",
      "alias" => "pro",
      "period" => "year",
      "price" => "$64.99",
      "platformKey" => "google"
    }
  }

  def plans, do: @default_plans
  def find_plan(key), do: Map.get(@default_plans, key)
  def default_plan, do: @default_plans[""]

  def get_period_time(""), do: 0
  def get_period_time("year"), do: 365 * 86_400_000
  def get_period_time("month"), do: round(365 * 86_400_000 / 12)

  def store_record(store, record) do
    pk = record["platformKey"] || ""
    tx = record["transactionId"]

    if tx != nil and
         Enum.any?(
           Store.list(store, :payments),
           &(&1["platformKey"] == pk and &1["transactionId"] == tx)
         ) do
      raise ConflictError,
        message: "Duplicate payment record for #{pk}:#{tx}",
        platform_key: pk,
        transaction_id: tx
    end

    now = Store.now_iso()

    Store.put(store, :payments, %{
      "id" => Store.uuid(),
      "userId" => record["userId"],
      "transactionId" => tx,
      "productId" => record["productId"],
      "platformKey" => pk,
      "data" => record["data"] || %{},
      "receipt" => record["receipt"],
      "createdAt" => now,
      "updatedAt" => now
    })
  end
end

defmodule Molecule.Resources.PaymentMethod do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-payment-method`.
  Self-scoped saved payment methods with single-default invariant, SetupIntent
  idempotency key bucketing, and customer mapping.
  """
  alias Molecule.Resources.Store

  def provider_name, do: "stripe"
  def table_name, do: "payment_methods"

  def idempotency_key(user_id, now_ms \\ System.system_time(:millisecond)) do
    bucket = div(now_ms, 300_000)

    :crypto.hash(:sha256, "payment-method-intent:#{user_id}:#{bucket}")
    |> Base.encode16(case: :lower)
  end

  def attach(store, user_id, pm) do
    existing = Store.list(store, :payment_methods) |> Enum.filter(&(&1["userId"] == user_id))
    is_default = existing == []

    Store.put(store, :payment_methods, %{
      "id" => Store.uuid(),
      "userId" => user_id,
      "provider" => "stripe",
      "providerCustomerId" => pm["customerId"],
      "providerPaymentMethodId" => pm["id"],
      "last4" => pm["last4"],
      "brand" => pm["brand"],
      "expMonth" => pm["expMonth"],
      "expYear" => pm["expYear"],
      "isDefault" => is_default,
      "createdAt" => Store.now_iso()
    })
  end

  def set_default(store, user_id, id) do
    target =
      Store.list(store, :payment_methods)
      |> Enum.find(&(&1["id"] == id and &1["userId"] == user_id))

    if target == nil do
      {:error, :not_found}
    else
      Enum.each(Store.list(store, :payment_methods), fn pm ->
        if pm["userId"] == user_id do
          Store.update(
            store,
            :payment_methods,
            &(&1["id"] == pm["id"]),
            &Map.put(&1, "isDefault", pm["id"] == id)
          )
        end
      end)

      {:ok, Store.list(store, :payment_methods) |> Enum.find(&(&1["id"] == id))}
    end
  end
end

defmodule Molecule.Resources.Product do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-product`.
  Product catalog with integer cent pricing, unique slug generation, soft deletion,
  variants, and fail-closed admin permission checks.
  """
  alias Molecule.Resources.Store

  def admin?(session) when is_map(session) do
    session["isAdmin"] == true or
      session["role"] == "admin" or
      "admin" in (session["roles"] || []) or
      Enum.any?(session["permissions"] || [], &(&1 in ["admin", "product:manage"]))
  end

  def admin?(_), do: false

  def create_product(store, input) do
    base = Molecule.Slug.slugify(input["name"] || "")
    if base == "", do: raise("product.error.invalidName")
    taken = Store.list(store, :products) |> MapSet.new(& &1["slug"])
    slug = unique_slug(base, taken, 1)
    now = Store.now_iso()

    Store.put(store, :products, %{
      "id" => Store.uuid(),
      "name" => input["name"],
      "slug" => slug,
      "description" => input["description"],
      "price" => input["price"] || 0,
      "currency" => input["currency"] || "USD",
      "status" => input["status"] || "draft",
      "sku" => input["sku"],
      "inventory" => input["inventory"],
      "createdAt" => now,
      "updatedAt" => now,
      "deletedAt" => nil
    })
  end

  def soft_delete(store, id) do
    Store.update(store, :products, &(&1["id"] == id and &1["deletedAt"] == nil), fn p ->
      now = Store.now_iso()
      %{p | "deletedAt" => now, "updatedAt" => now}
    end)
  end

  defp unique_slug(base, taken, n) do
    cand = if n == 1, do: base, else: "#{base}-#{n}"
    if MapSet.member?(taken, cand), do: unique_slug(base, taken, n + 1), else: cand
  end
end

defmodule Molecule.Resources.Property do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-property`.
  Real-estate properties with active/owner visibility scoping, unit recounting,
  photos, and deduplicated lowercase amenities.
  """
  alias Molecule.Resources.Store

  def create_property(store, owner_id, input) do
    cc = input["countryCode"] || ""
    if not Regex.match?(~r/\A[A-Za-z]{2}\z/, cc), do: raise("property.error.addressRequired")
    now = Store.now_iso()

    Store.put(store, :properties, %{
      "id" => Store.uuid(),
      "ownerId" => owner_id,
      "name" => input["name"],
      "slug" => Molecule.Slug.slugify(input["name"]),
      "type" => input["type"] || "apartment",
      "status" => input["status"] || "draft",
      "addressLine1" => input["addressLine1"],
      "city" => input["city"],
      "countryCode" => String.upcase(cc),
      "unitCount" => 0,
      "createdAt" => now,
      "updatedAt" => now,
      "deletedAt" => nil
    })
  end

  def visible_to?(prop, viewer_id) do
    prop["deletedAt"] == nil and (prop["status"] == "active" or prop["ownerId"] == viewer_id)
  end

  def add_unit(store, property_id, unit) do
    row =
      Store.put(
        store,
        :property_units,
        Map.merge(
          %{"id" => Store.uuid(), "propertyId" => property_id, "isAvailable" => true},
          unit
        )
      )

    cnt = Store.list(store, :property_units) |> Enum.count(&(&1["propertyId"] == property_id))
    Store.update(store, :properties, &(&1["id"] == property_id), &Map.put(&1, "unitCount", cnt))
    row
  end
end

defmodule Molecule.Resources.RoomType do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-room-type`.
  Property room types with capacity/rate/unit validation and admin gating.
  """
  alias Molecule.Resources.Store

  def validate_create_input(input) when is_map(input) do
    cond do
      not is_binary(input["propertyId"]) or input["propertyId"] == "" ->
        {:error, "roomType.error.fieldsRequired"}

      not is_binary(input["name"]) or input["name"] == "" ->
        {:error, "roomType.error.fieldsRequired"}

      not is_binary(input["currency"]) or input["currency"] == "" ->
        {:error, "roomType.error.fieldsRequired"}

      not is_integer(input["capacity"]) or input["capacity"] < 1 ->
        {:error, "roomType.error.invalidCapacity"}

      not is_integer(input["baseRateCents"]) or input["baseRateCents"] < 0 ->
        {:error, "roomType.error.invalidRate"}

      input["totalUnits"] != nil and
          (not is_integer(input["totalUnits"]) or input["totalUnits"] < 0) ->
        {:error, "roomType.error.invalidTotalUnits"}

      true ->
        :ok
    end
  end

  def create_room_type(store, input) do
    case validate_create_input(input) do
      {:error, e} ->
        {:error, e}

      :ok ->
        now = Store.now_iso()

        row =
          Store.put(store, :room_types, %{
            "id" => Store.uuid(),
            "propertyId" => input["propertyId"],
            "name" => input["name"],
            "capacity" => input["capacity"],
            "baseRateCents" => input["baseRateCents"],
            "currency" => input["currency"],
            "amenities" => input["amenities"] || [],
            "photos" => input["photos"] || [],
            "totalUnits" => input["totalUnits"] || 0,
            "active" => Map.get(input, "active", true),
            "createdAt" => now,
            "updatedAt" => now
          })

        {:ok, row}
    end
  end
end
