defmodule Molecule.WebhookTest do
  use ExUnit.Case
  alias Molecule.{Webhook, Activity, Bond}
  alias Molecule.Webhook.{HTTP, Queue, Capture}
  @url "http://127.0.0.1:1/test"
  @event "account.changed"
  @data %{"n" => 2}
  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/webhooks.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  setup do
    old = for k <- ~w(webhook activity-sink), do: {k, Bond.get(k)}
    on_exit(fn -> for {k, v} <- old, do: if(v, do: Bond.bond(k, v), else: Bond.unbond(k)) end)
    :ok
  end

  def record(pid, row), do: send(pid, {:event, row})
  def dispatch(_, "offline", _), do: raise("transport failed")
  def dispatch(_, _, _), do: []
  defp json(v), do: Jason.decode!(Jason.encode!(v))
  defp normalize(v) when is_list(v), do: Enum.map(v, &normalize/1)

  defp normalize(v) when is_map(v) do
    Map.new(v, fn
      {k, v} when k in ["createdAt", "timestamp"] ->
        assert {:ok, _, 0} = DateTime.from_iso8601(v)
        {k, :timestamp}

      {k, v} when k in ["id", "deliveryKey", "webhookId", "deliveryId"] ->
        raw = String.replace_prefix(v, "captured-", "")
        assert {:ok, ^raw} = Ecto.UUID.cast(raw)
        {k, if(raw == v, do: :id, else: :captured)}

      {"duration", v} ->
        assert is_integer(v) and v >= 0
        {"duration", :elapsed}

      {k, v} ->
        {k, normalize(v)}
    end)
  end

  defp normalize(v), do: v
  defp compare(v, expected), do: assert(normalize(json(v)) == normalize(expected))

  defp wait(key, count, tries \\ 100) do
    log = Webhook.get_delivery_log(key)

    if length(log) < count and tries > 0 do
      Process.sleep(5)
      wait(key, count, tries - 1)
    else
      log
    end
  end

  defp exercise(kind, ref) do
    r = Webhook.register(@url, [@event], %{"secret" => "fixture", "retryCount" => 1})
    compare(r, ref["registration"])
    compare(Webhook.list(), ref["list"])
    if kind != :capture, do: assert(Webhook.dispatch("other", @data) == ref["noMatch"])
    [result] = Webhook.dispatch(@event, @data)
    compare([result], ref["results"])
    if kind != :capture, do: assert(result.webhookId == r.id)
    history = wait(r.id, length(ref["history"]))
    compare(history, ref["history"])
    if kind != :capture, do: assert(Enum.any?(history, &(&1.id == result.deliveryId)))
    retry = Webhook.retry(result.deliveryId)
    compare(retry, ref["retry"])
    final = wait(r.id, length(ref["final"]))
    compare(final, ref["final"])
    compare(Webhook.get_delivery_log(r.id, %{"limit" => 1, "offset" => 1}), ref["page"])
    if kind == :http, do: assert(length(Enum.uniq_by(final, & &1.deliveryKey)) == 1)

    if kind == :queue,
      do: assert(MapSet.new(final, & &1.id) == MapSet.new([result.deliveryId, retry.deliveryId]))

    assert :ok = Webhook.unregister(r.id)
    assert Webhook.list() == ref["empty"]

    if kind != :capture do
      [e1, e2, e3] = ref["errors"]
      assert_raise ArgumentError, e1, fn -> Webhook.unregister("missing") end
      assert_raise ArgumentError, e2, fn -> Webhook.retry("missing") end

      assert_raise ArgumentError, String.replace(e3, "<webhook>", r.id), fn ->
        Webhook.retry(result.deliveryId)
      end
    end

    result
  end

  test "published webhook capture, forwarding, failure propagation and activity events", %{
    ref: ref
  } do
    Activity.set_sink({__MODULE__, self()})
    Webhook.set_provider(Capture, [])
    result = exercise(:capture, ref["capture"])
    Webhook.set_provider(Capture, real: {__MODULE__, []})
    assert [] = Webhook.dispatch("ok", @data)
    assert_raise RuntimeError, ref["error"], fn -> Webhook.dispatch("offline", @data) end

    logs =
      for _ <- 1..3 do
        assert_received {:event, row}
        row
      end

    compare(logs, ref["logs"])
    assert result.webhookId == "captured-" <> hd(logs).id
  end

  test "published HTTP webhook registration, private target refusal, delivery log and retry", %{
    ref: ref
  } do
    Webhook.set_provider(HTTP, start_supervised!({HTTP, retry_delay: 1}))
    exercise(:http, ref["http"])
  end

  test "published queued webhook acceptance, completion, pagination and requeue", %{ref: ref} do
    Webhook.set_provider(Queue, start_supervised!({Queue, base_delay: 1}))
    exercise(:queue, ref["queue"])
  end

  test "signed webhook retries preserve the delivery key and respect queue concurrency" do
    parent = self()

    for provider <- [HTTP, Queue] do
      counter = :atomics.new(2, [])

      post = fn url, headers, body, timeout ->
        n = :atomics.add_get(counter, 1, 1)
        active = :atomics.add_get(counter, 2, 1)
        send(parent, {:post, url, headers, body, timeout, active})
        Process.sleep(5)
        :atomics.sub(counter, 2, 1)
        if n == 1, do: 503, else: 204
      end

      Webhook.set_provider(
        provider,
        start_supervised!({provider, [post: post, concurrency: 1, base_delay: 1, retry_delay: 1]})
      )

      r = Webhook.register(@url, [@event], %{"secret" => "fixture", "retryCount" => 1})
      [first] = Webhook.dispatch(@event, @data)
      [second] = Webhook.dispatch(@event, @data)
      if provider == Queue, do: assert(first.status == 202 and second.status == 202)
      log = wait(r.id, if(provider == Queue, do: 2, else: 3))
      assert Enum.count(log, & &1.success) == 2

      keys =
        for _ <- 1..3 do
          assert_receive {:post, @url, headers, body, 30000, 1}
          assert Jason.decode!(body) == @data
          assert headers["x-webhook-event"] == @event

          assert headers["x-webhook-signature"] ==
                   Base.encode16(:crypto.mac(:hmac, :sha256, "fixture", body), case: :lower)

          headers["x-webhook-delivery-id"]
        end

      if provider == HTTP do
        assert [k, k, next] = keys
        refute k == next
      else
        assert keys == [nil, nil, nil]
      end
    end
  end
end
