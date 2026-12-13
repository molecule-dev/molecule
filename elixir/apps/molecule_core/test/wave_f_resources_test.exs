defmodule Molecule.WaveFResourcesTest do
  use ExUnit.Case, async: false

  alias Molecule.Resources.{
    ActivityFeed,
    AiConversation,
    ApiKey,
    Article,
    Booking,
    Cart,
    Course,
    DeviceAuthToken,
    EventType,
    FeatureFlag,
    Firmware,
    ForumThread,
    Grade,
    Inventory,
    Invoice,
    JournalEntry,
    Medication,
    Meeting,
    Message,
    Order,
    Payment,
    PaymentMethod,
    Product,
    Project,
    Property,
    Readings,
    Reputation,
    RoomType,
    Share,
    StatusPage,
    Store,
    Subscriber,
    Task,
    Template,
    Thread,
    Trash,
    VersionHistory,
    WikiPage,
    Workspace
  }

  setup_all do
    script = Path.expand("../../../reference/wave-f-resources.mjs", __DIR__)
    {raw, 0} = System.cmd("node", [script], stderr_to_stdout: false)
    {:ok, ref: Jason.decode!(raw)}
  end

  test "1-8. Platform resources (api-key, device-auth-token, feature-flag, firmware, share, status-page, version-history, trash) match npm",
       %{ref: ref} do
    r = ref["platform"]
    {:ok, s} = Store.start_link()

    # api-key
    assert ApiKey.default_prefix() == r["apiKey"]["prefix"]
    assert ApiKey.plaintext_bytes() == r["apiKey"]["bytes"]
    assert ApiKey.hash_plaintext_token("sk_demo_token_12345678") == r["apiKey"]["hash"]
    assert ApiKey.mask_plaintext_token("sk_demo_token_12345678") == r["apiKey"]["mask"]

    assert [
             ApiKey.constant_time_equal?("abc", "abc"),
             ApiKey.constant_time_equal?("abc", "abd"),
             ApiKey.constant_time_equal?("abc", "abcd")
           ] == r["apiKey"]["eq"]

    created_key = ApiKey.create_api_key(s, %{"user_id" => "u1", "name" => "CI"})
    assert ApiKey.verify_api_key(s, created_key["plaintext"])["id"] == created_key["apiKey"]["id"]
    rotated = ApiKey.rotate_api_key(s, created_key["apiKey"]["id"])
    assert ApiKey.verify_api_key(s, created_key["plaintext"]) == nil
    assert ApiKey.verify_api_key(s, rotated["plaintext"])["id"] == rotated["apiKey"]["id"]

    # device-auth-token
    assert DeviceAuthToken.default_prefix() == r["deviceAuthToken"]["prefix"]

    assert DeviceAuthToken.hash_plaintext_token("dvt_demo_token_12345678") ==
             r["deviceAuthToken"]["hash"]

    assert DeviceAuthToken.mask_plaintext_token("dvt_demo_token_12345678") ==
             r["deviceAuthToken"]["mask"]

    dt = DeviceAuthToken.issue_token(s, %{"device_id" => "d1"})
    assert DeviceAuthToken.verify_token(s, dt["plaintext"])["device_id"] == "d1"
    DeviceAuthToken.record_token_use(s, dt["token"]["id"], "198.51.100.1")
    assert hd(DeviceAuthToken.list_tokens(s, "d1"))["last_used_ip"] == "198.51.100.1"

    # feature-flag
    assert FeatureFlag.flag_types() == r["featureFlag"]["types"]
    assert FeatureFlag.flag_states() == r["featureFlag"]["states"]
    ff = FeatureFlag.create_flag(s, "u1", %{"key" => "dark_mode", "name" => "Dark Mode"})
    assert ff["state"] == "off"

    FeatureFlag.add_rule(s, "u1", ff["id"], %{
      "attribute" => "plan",
      "operator" => "eq",
      "value" => "pro",
      "priority" => 10
    })

    assert length(FeatureFlag.list_rules(s, ff["id"])) == 1
    assert FeatureFlag.delete_flag(s, "u1", ff["id"])

    # firmware
    fw = Firmware.create_firmware(s, "u1", %{"version" => "1.2.0", "device_type" => "sensor"})

    assert {:error, :not_published} ==
             Firmware.create_rollout(s, "u1", %{"firmware_id" => fw["id"], "device_ids" => ["d1"]})

    Firmware.publish_firmware(s, "u1", fw["id"])

    {:ok, rollout} =
      Firmware.create_rollout(s, "u1", %{"firmware_id" => fw["id"], "device_ids" => ["d1", "d2"]})

    {:ok, r1} = Firmware.record_device_status(s, rollout["id"], "d1", "completed")
    assert r1["progress_percent"] == 50
    {:ok, r2} = Firmware.record_device_status(s, rollout["id"], "d2", "completed")
    assert r2["status"] == "completed" and r2["progress_percent"] == 100

    # share
    assert Share.share_roles() == r["share"]["roles"]

    assert [
             Share.compare_roles("owner", "viewer") > 0,
             Share.role_satisfies?("editor", "commenter"),
             Share.role_satisfies?("viewer", "editor"),
             Share.expired?("2000-01-01T00:00:00.000Z"),
             Share.expired?("2099-01-01T00:00:00.000Z")
           ] == r["share"]["cmp"]

    assert String.length(Share.generate_slug()) == r["share"]["slugLen"]

    Share.grant_share(s, %{
      "resourceType" => "doc",
      "resourceId" => "doc1",
      "principalType" => "team",
      "principalId" => "t1",
      "role" => "editor"
    })

    assert Share.get_effective_role(s, "doc", "doc1", "u1", ["t1"]) == "editor"

    link =
      Share.create_share_link(s, %{
        "resourceType" => "doc",
        "resourceId" => "doc1",
        "role" => "viewer"
      })

    assert Share.resolve_share_link(s, link["slug"])["id"] == link["id"]
    Share.revoke_share_link(s, link["id"])
    assert Share.resolve_share_link(s, link["slug"]) == nil

    # status-page
    assert r["statusPage"]["ns"] == "status"

    svc =
      StatusPage.create_service(s, %{"name" => "API", "url" => "https://api.example.com/health"})

    StatusPage.record_check(s, svc["id"], "degraded", 200, 350)
    assert StatusPage.get_status(s)["status"] == "degraded"

    # version-history
    assert VersionHistory.diff_snapshots(%{"a" => 1, "b" => "old", "c" => true}, %{
             "a" => 1,
             "b" => "new",
             "d" => 42
           }) == r["versionHistory"]["diff"]

    v1 = VersionHistory.create_version(s, "doc", "d1", %{"title" => "v1"}, "u1")
    v2 = VersionHistory.create_version(s, "doc", "d1", %{"title" => "v2"}, "u1")
    assert v1["version"] == 1 and v1["changes"] == nil

    assert v2["version"] == 2 and
             v2["changes"] == %{"title" => %{"before" => "v1", "after" => "v2"}}

    v3 = VersionHistory.restore_version(s, v1["id"], "u1")
    assert v3["version"] == 3 and v3["snapshot"] == %{"title" => "v1"}

    # trash
    tr = Trash.trash_item(s, "note", "n1", "u1", %{"body" => "keep"})
    assert {:error, :no_restore_handler} == Trash.restore_from_trash(s, tr["id"], "u1", %{})
    {:ok, restored} = Trash.restore_from_trash(s, tr["id"], "u1", %{"note" => fn _ -> :ok end})
    assert restored["restoredAt"] != nil

    assert {:error, :already_resolved} ==
             Trash.restore_from_trash(s, tr["id"], "u1", %{"note" => fn _ -> :ok end})

    Store.stop(s)
  end

  test "9-18. Engagement resources (reputation, activity-feed, ai-conversation, article, forum-thread, message, thread, subscriber, wiki-page, journal-entry) match npm",
       %{ref: ref} do
    r = ref["engagement"]
    {:ok, s} = Store.start_link()

    # reputation
    assert Reputation.default_level_thresholds() == r["reputation"]["thresholds"]

    assert Enum.map([-5, 0, 100, 500, 5000], &Reputation.compute_level/1) ==
             r["reputation"]["levels"]

    Reputation.record_event(s, "u1", "answer", 150)
    assert Reputation.get_score(s, "u1")["level"] == 1
    b1 = Reputation.award_badge(s, "u1", "helper")
    assert Reputation.award_badge(s, "u1", "helper")["id"] == b1["id"]
    assert Reputation.revoke_badge(s, "u1", "helper") == true

    # activity-feed
    a1 =
      ActivityFeed.log_activity(s, "u1", %{
        "action" => "create",
        "resourceType" => "post",
        "resourceId" => "p1",
        "createdAt" => "2026-06-01T00:00:00Z"
      })

    _a2 =
      ActivityFeed.log_activity(s, "u2", %{
        "action" => "edit",
        "resourceType" => "post",
        "resourceId" => "p1",
        "createdAt" => "2026-06-01T01:00:00Z"
      })

    assert ActivityFeed.get_unseen_count(s, "u1") == 2
    ActivityFeed.mark_seen(s, "u1", a1["id"])
    assert ActivityFeed.get_unseen_count(s, "u1") == 1

    # ai-conversation
    AiConversation.append_message(s, "proj1", "user", "hello")
    assert length(AiConversation.history(s, "proj1")["messages"]) == 1
    assert AiConversation.map_attachment(%{"mediaType" => "image/png"})["type"] == "image"
    assert :ok == AiConversation.clear(s, "proj1")

    # article
    assert Enum.sort(MapSet.to_list(Article.reserved_slugs())) == r["article"]["reserved"]

    art =
      Article.create_article(s, "u1", %{
        "title" => "Feed",
        "body" => "Hello",
        "tagList" => ["elixir", "elixir"],
        "status" => "draft"
      })

    assert art["slug"] == "feed-2"
    assert Article.get_by_slug(s, "feed-2", "other") == nil
    assert Article.get_by_slug(s, "feed-2", "u1")["id"] == art["id"]

    # forum-thread
    assert ForumThread.statuses() == r["forumThread"]["statuses"]
    ft = ForumThread.create_thread(s, "u1", %{"title" => "Welcome", "body" => "Hello"})
    {:ok, rep} = ForumThread.create_reply(s, ft["id"], "u2", "Hi!")
    assert ForumThread.cast_vote(s, "u1", "thread", ft["id"], 1)["score"] == 1
    assert ForumThread.cast_vote(s, "u1", "thread", ft["id"], -1)["score"] == -1
    assert ForumThread.delete_reply(s, rep["id"])["body"] == "[deleted]"

    # message
    assert Tuple.to_list(Message.canonicalise_participants("user-b", "user-a")) ==
             r["message"]["pair"]

    assert Message.thread_room_id("t1") == r["message"]["room"]
    mth = Message.get_or_create_thread(s, "user-b", "user-a")
    Message.send_message(s, mth["id"], "user-a", "ping")
    assert Message.total_unread_count(s, "user-b") == 1
    Message.mark_read(s, mth["id"], "user-b")
    assert Message.total_unread_count(s, "user-b") == 0

    # thread
    th = Thread.create_thread(s, "u1", %{"title" => "Support"})
    {:ok, tm} = Thread.add_message(s, th["id"], "u1", "Need help")
    assert Thread.get_unread_count(s, "u1") == 1
    Thread.mark_read(s, th["id"], "u1", tm["id"])
    assert Thread.get_unread_count(s, "u1") == 0

    # subscriber
    assert Subscriber.channels() == r["subscriber"]["channels"]
    assert Subscriber.statuses() == r["subscriber"]["statuses"]

    assert [
             Subscriber.valid_address?("email", "ada@example.com"),
             Subscriber.valid_address?("email", "not-email"),
             Subscriber.valid_address?("sms", "+15551234567"),
             Subscriber.valid_address?("webhook", "https://hooks.example.com/cb"),
             Subscriber.valid_address?("webhook", "ftp://bad")
           ] == r["subscriber"]["valid"]

    {:ok, sub} = Subscriber.subscribe(s, %{"channel" => "email", "address" => "ada@example.com"})
    {:ok, conf} = Subscriber.confirm(s, sub["confirmToken"])
    assert conf["status"] == "confirmed" and not Map.has_key?(conf, "confirmToken")
    {:ok, unsub} = Subscriber.unsubscribe(s, sub["unsubscribeToken"])
    assert unsub["status"] == "unsubscribed"

    # wiki-page
    sp = WikiPage.create_space(s, "u1", %{"name" => "Docs"})
    {:ok, p1} = WikiPage.create_page(s, sp["id"], %{"title" => "Root"})
    {:ok, p2} = WikiPage.create_page(s, sp["id"], %{"title" => "Child", "parent_id" => p1["id"]})
    assert Enum.map(WikiPage.get_breadcrumbs(s, p2["id"]), & &1["slug"]) == ["root", "child"]

    # journal-entry
    assert JournalEntry.score_by_level() == r["journalEntry"]["scores"]

    je =
      JournalEntry.create_entry(s, "u1", %{
        "title" => "Day 1",
        "body" => "  Hello   world  ",
        "mood" => "good"
      })

    assert je["preview"] == r["journalEntry"]["preview"]

    assert JournalEntry.compute_streak(["2026-06-01", "2026-05-31", "2026-05-29"], ~D[2026-06-01]) ==
             2

    Store.stop(s)
  end

  test "19-29. Commerce resources (booking, cart, event-type, inventory, invoice, order, payment, payment-method, product, property, room-type) match npm",
       %{ref: ref} do
    r = ref["commerce"]
    {:ok, s} = Store.start_link()

    # booking
    assert Booking.statuses() == r["booking"]["statuses"]
    assert Booking.status_transitions() == r["booking"]["transitions"]

    assert String.replace(Booking.compute_end_time("2026-06-01T10:00:00.000Z", 45), "Z", ".000Z")
           |> String.replace(".000.000Z", ".000Z") == r["booking"]["end"]

    assert length(Booking.generate_time_slots("2026-06-01", 60, [])) == r["booking"]["slotCount"]

    {:ok, bk} =
      Booking.book(s, "u1", %{
        "resourceType" => "room",
        "resourceId" => "r1",
        "startTime" => "2026-06-01T10:00:00Z",
        "duration" => 60
      })

    assert {:error, :conflict} ==
             Booking.book(s, "u2", %{
               "resourceType" => "room",
               "resourceId" => "r1",
               "startTime" => "2026-06-01T10:30:00Z",
               "duration" => 30
             })

    {:ok, conf} = Booking.transition(s, bk["id"], "u1", "confirmed")
    assert conf["status"] == "confirmed"

    # cart
    items = [
      %{"productId" => "p1", "name" => "Book", "price" => 19.99, "quantity" => 2},
      %{"productId" => "p2", "name" => "Pen", "price" => 2.5, "quantity" => 3}
    ]

    sub = Cart.compute_subtotal(items)
    assert sub == r["cart"]["sub"]

    assert Cart.compute_discount(sub, %{"type" => "percentage", "value" => 10}) ==
             r["cart"]["discPct"]

    assert Cart.compute_discount(sub, %{"type" => "fixed", "value" => 1000}) ==
             r["cart"]["discFix"]

    # event-type
    assert EventType.location_kinds() == r["eventType"]["kinds"]

    slots =
      EventType.generate_slots(%{
        "date" => "2026-06-01",
        "durationMinutes" => 30,
        "bufferBeforeMinutes" => 0,
        "bufferAfterMinutes" => 15,
        "rules" => [%{"day_of_week" => 1, "start_minute" => 540, "end_minute" => 630}]
      })

    assert length(slots) == r["eventType"]["slotCount"]

    # inventory
    si =
      Inventory.to_stock_info(%{
        "productId" => "p1",
        "variantId" => nil,
        "total" => 10,
        "reserved" => 3,
        "lowStockThreshold" => 10
      })

    assert si["available"] == r["inventory"]["stock"]["available"]
    assert si["isLowStock"] == r["inventory"]["stock"]["isLowStock"]
    {:ok, _} = Inventory.update_stock(s, "p1", %{"type" => "set", "quantity" => 10})

    {:ok, res} =
      Inventory.reserve(s, "p1", %{"quantity" => 4, "orderId" => "o1", "userId" => "u1"})

    assert :ok == Inventory.confirm(s, res["id"])

    # invoice
    assert Invoice.statuses() == r["invoice"]["statuses"]

    totals =
      Invoice.compute_totals(
        [%{"quantity" => 2, "unit_price" => 125.5}, %{"quantity" => 1, "unit_price" => 49.0}],
        8.25
      )

    assert totals == r["invoice"]["totals"]

    inv =
      Invoice.create_invoice(s, "u1", %{
        "client_id" => "c1",
        "items" => [%{"quantity" => 1, "unit_price" => 100.0}]
      })

    paid = Invoice.record_payment(s, "u1", inv["id"], 100.0)
    assert paid["status"] == "paid"

    # order
    assert Order.statuses() == r["order"]["statuses"]
    assert Order.status_transitions() == r["order"]["transitions"]
    assert Order.buyer_allowed_transitions() == r["order"]["buyerAllowed"]
    assert Order.compute_subtotal(items) == r["order"]["sub"]
    ord = Order.create_order(s, "u1", %{"items" => items})
    assert {:error, :merchant_forbidden} == Order.update_status(s, ord["id"], "confirmed")
    {:ok, confirmed} = Order.update_status(s, ord["id"], "confirmed", merchant: true)
    assert confirmed["status"] == "confirmed"

    # payment
    assert Enum.sort(Map.keys(Payment.plans())) == r["payment"]["planKeys"]
    assert Payment.default_plan()["price"] == r["payment"]["freePrice"]
    assert Payment.find_plan("stripeMonthly")["price"] == r["payment"]["stripeMonthly"]

    Payment.store_record(s, %{
      "userId" => "u1",
      "platformKey" => "stripe",
      "transactionId" => "tx1",
      "productId" => "pro"
    })

    assert_raise Payment.ConflictError, fn ->
      Payment.store_record(s, %{
        "userId" => "u1",
        "platformKey" => "stripe",
        "transactionId" => "tx1",
        "productId" => "pro"
      })
    end

    # payment-method
    assert PaymentMethod.provider_name() == r["paymentMethod"]["provider"]
    assert PaymentMethod.table_name() == r["paymentMethod"]["table"]

    pm1 =
      PaymentMethod.attach(s, "u1", %{
        "id" => "pm_1",
        "customerId" => "cus_1",
        "last4" => "4242",
        "brand" => "visa",
        "expMonth" => 12,
        "expYear" => 2030
      })

    pm2 =
      PaymentMethod.attach(s, "u1", %{
        "id" => "pm_2",
        "customerId" => "cus_1",
        "last4" => "1111",
        "brand" => "visa",
        "expMonth" => 12,
        "expYear" => 2030
      })

    assert pm1["isDefault"] == true and pm2["isDefault"] == false
    {:ok, new_def} = PaymentMethod.set_default(s, "u1", pm2["id"])
    assert new_def["isDefault"] == true

    # product
    assert Product.admin?(%{"permissions" => [r["product"]["perm"]]})
    p1 = Product.create_product(s, %{"name" => "Widget", "price" => 1500})
    p2 = Product.create_product(s, %{"name" => "Widget", "price" => 1500})
    assert p1["slug"] == "widget" and p2["slug"] == "widget-2"

    # property
    prop =
      Property.create_property(s, "u1", %{
        "name" => "Loft",
        "addressLine1" => "1 Main",
        "city" => "NYC",
        "countryCode" => "us"
      })

    assert prop["countryCode"] == "US"
    assert not Property.visible_to?(prop, "other") and Property.visible_to?(prop, "u1")
    Property.add_unit(s, prop["id"], %{"name" => "Unit A"})

    # room-type
    {:error, err} =
      RoomType.validate_create_input(%{
        "propertyId" => "p1",
        "name" => "Suite",
        "currency" => "USD",
        "capacity" => 0,
        "baseRateCents" => 1000
      })

    assert err == r["roomType"]["badCapErr"]

    Store.stop(s)
  end

  test "30-38. Productivity resources (course, grade, medication, meeting, project, readings, task, template, workspace) match npm",
       %{ref: ref} do
    r = ref["productivity"]
    {:ok, s} = Store.start_link()

    # course
    assert [
             Course.courses_table(),
             Course.course_modules_table(),
             Course.course_module_items_table(),
             Course.course_enrollments_table()
           ] == r["course"]["tables"]

    c =
      Course.create_course(s, %{
        "org_id" => "o1",
        "title" => "Elixir 101",
        "created_by" => "inst1"
      })

    e1 = Course.create_enrollment(s, %{"user_id" => "stu1", "course_id" => c["id"]})

    assert Course.create_enrollment(s, %{"user_id" => "stu1", "course_id" => c["id"]})["id"] ==
             e1["id"]

    assert Course.course_staff?(s, "inst1", c["id"]) and
             not Course.course_staff?(s, "stu1", c["id"])

    # grade
    pct = Grade.to_percent(88, 100)
    assert pct == r["grade"]["pct"]
    assert Grade.resolve_letter(pct) == r["grade"]["letter"]
    assert Grade.resolve_rung(93)["gpaPoints"] == r["grade"]["topGpa"]

    # medication
    assert Medication.frequencies() == r["medication"]["freqs"]
    assert Medication.log_statuses() == r["medication"]["logStatuses"]
    Medication.log_dose(s, "m1", "u1", "taken")
    Medication.log_dose(s, "m1", "u1", "late")
    assert Medication.adherence_rate(s, "u1") == %{"taken" => 1, "total" => 2, "rate" => 0.5}

    # meeting
    assert Meeting.statuses() == r["meeting"]["statuses"]

    mt =
      Meeting.create_meeting(s, "u1", %{
        "title" => "Sync",
        "scheduled_at" => "2026-06-01T10:00:00Z"
      })

    mt2 =
      Meeting.update_meeting(s, "u1", mt["id"], %{
        "started_at" => "2026-06-01T10:00:00Z",
        "ended_at" => "2026-06-01T10:30:00Z"
      })

    assert mt2["duration_seconds"] == 1800

    # project
    assert Project.project_types() == r["project"]["types"]
    assert Project.project_type?("api") == r["project"]["validApi"]
    assert Project.project_type?("nope") == r["project"]["validBad"]
    proj = Project.create_project(s, "u1", %{"name" => "My App", "projectType" => "api"})
    proj2 = Project.update_project(s, "u1", proj["id"], %{"settings" => %{"a" => 1}})
    proj3 = Project.update_project(s, "u1", proj2["id"], %{"settings" => %{"b" => 2}})
    assert proj3["settings"] == %{"a" => 1, "b" => 2}

    # readings
    assert Readings.granularities() == r["readings"]["grans"]

    Readings.ingest(s, "u1", %{
      "sensor_id" => "s1",
      "metric" => "temp",
      "value" => 20,
      "recorded_at" => "2026-06-01T10:01:00Z"
    })

    Readings.ingest(s, "u1", %{
      "sensor_id" => "s1",
      "metric" => "temp",
      "value" => 24,
      "recorded_at" => "2026-06-01T10:04:00Z"
    })

    [agg] = Readings.aggregate(s, "u1", "5min")
    assert agg["avg"] == 22.0 and agg["count"] == 2

    # task
    tk = Task.create_task(s, "u1", %{"title" => "Ship", "recurrence_rule" => "every 2 weeks"})
    assert tk["completed"] == r["task"]["completed"]
    assert tk["recurring"] == r["task"]["recurring"]
    tk_done = Task.set_completed(s, "u1", tk["id"], true)
    assert tk_done["completed"] == true and tk_done["completed_at"] != nil

    # template
    inst =
      Template.instantiate_template(
        %{
          "snapshot" => %{"title" => "Hello {{name}}", "nested" => ["{{missing}}", "{{opt}}"]},
          "variables" => [
            %{"name" => "name", "required" => true},
            %{"name" => "opt", "defaultValue" => "fallback"},
            %{"name" => "reqEmpty", "required" => true}
          ]
        },
        %{"name" => "Ada"}
      )

    assert inst["payload"] == r["template"]["payload"]
    assert inst["missingVariables"] == r["template"]["missing"]

    # workspace
    assert Workspace.workspace_roles() == r["workspace"]["roles"]

    assert [
             Workspace.role_at_least?("owner", "admin"),
             Workspace.role_at_least?("member", "admin")
           ] == r["workspace"]["atLeast"]

    {:ok, ws} = Workspace.create_workspace(s, "u1", %{"name" => "Acme"})
    assert {:error, :last_owner} == Workspace.update_member_role(s, ws["id"], "u1", "u1", "admin")

    Store.stop(s)
  end
end
