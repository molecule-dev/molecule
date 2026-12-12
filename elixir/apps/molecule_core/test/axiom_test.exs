defmodule Molecule.AxiomTest do
  use ExUnit.Case
  alias Molecule.Axiom
  alias Molecule.Analytics.Axiom, as: Analytics
  alias Molecule.Logger.Axiom, as: Logger

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/axiom.mjs", __DIR__)])
    %{ref: Jason.decode!(raw)}
  end

  defp json(x), do: Jason.decode!(Jason.encode!(x))

  defp options(responses) do
    owner = self()
    {:ok, queue} = Agent.start_link(fn -> responses end)

    plug = fn c ->
      {status, body} =
        Agent.get_and_update(queue, fn
          [] -> {{200, %{}}, []}
          [r | rest] -> {r, rest}
        end)

      {:ok, data, c} = Plug.Conn.read_body(c)
      events = String.split(data, "\n") |> Enum.map(&Jason.decode!/1)
      send(owner, {:request, Plug.Conn.request_url(c), Map.new(c.req_headers), events})

      c
      |> Plug.Conn.put_resp_header("retry-after", "0")
      |> Plug.Conn.put_status(status)
      |> Req.Test.json(body)
    end

    before = fn e ->
      unless e["event"] == "hidden",
        do:
          Map.update!(e, "_time", fn time ->
            if String.starts_with?(time, "2001"), do: time, else: "clock"
          end)
    end

    [
      token: "fixture",
      dataset: "a b",
      org_id: "tenant",
      edge_url: "https://fixture.invalid/",
      flush_interval_ms: 60000,
      max_batch_events: 20,
      max_queue_events: 4,
      max_batch_bytes: 1024,
      max_retries: 1,
      retry_base_ms: 1,
      service: "test",
      env: "ci",
      stamp: %{"source" => "demo"},
      before_send: before,
      plug: plug,
      warn: fn msg, detail -> send(owner, {:warn, msg, json(detail)}) end
    ]
  end

  defp batches(want) do
    for req <- want do
      assert_received {:request, url, headers, events}
      assert url == req["url"]
      assert Map.take(headers, Map.keys(req["headers"])) == req["headers"]

      normalize = fn rows ->
        Enum.map(rows, fn row ->
          if is_binary(row["fields"]), do: Map.update!(row, "fields", &Jason.decode!/1), else: row
        end)
      end

      assert normalize.(events) == normalize.(req["events"])
    end

    refute_received {:request, _, _, _}
  end

  test "published Axiom analytics events, batch counts, partial rejection, overload, retry and shutdown",
       %{ref: r} do
    pid =
      start_supervised!(
        {Analytics,
         options([{429, %{}}, {200, %{failed: 1}}, {401, %{}}, {503, %{}}, {503, %{}}])}
      )

    assert Analytics.enabled?(pid)
    assert Analytics.dataset(pid) == "a b"
    assert Axiom.ingest_url("a b") == r["url"]
    for [s, delay] <- r["delays"], do: assert(Axiom.retry_after_ms(s) == delay)

    for [op | args] <- r["operations"],
        do: apply(Analytics, String.to_existing_atom(op), [pid | args])

    [queued, first, bad, retry, ok, last] = r["stats"]
    assert json(Analytics.stats(pid)) == queued
    Analytics.flush(pid)
    assert json(Analytics.stats(pid)) == first

    for {event, expected} <- [{"bad", bad}, {"retry", retry}, {"ok", ok}] do
      Analytics.track(pid, %{name: event})
      Analytics.flush(pid)
      assert json(Analytics.stats(pid)) == expected
    end

    Analytics.track(pid, %{name: String.duplicate("x", 1500)})
    Analytics.shutdown(pid)
    Analytics.track(pid, %{name: "late"})
    assert json(Analytics.stats(pid)) == last
    assert length(r["batches"]) == 6
    batches(r["batches"])

    for %{"message" => msg, "detail" => detail} <- r["warnings"],
        do: assert_received({:warn, ^msg, ^detail})

    refute_received {:warn, _, _}
    off = start_supervised!({Axiom, [token: ""]})
    refute Axiom.enabled?(off)
    Axiom.ingest(off, %{"x" => "ignored"})
    assert json(Axiom.stats(off)) == r["disabled"]
  end

  test "published Axiom logger levels, mirrored arguments and structured or JSON fields", %{
    ref: r
  } do
    assert length(r["logs"]) == 2

    for {[_ | args], expected} <- Enum.zip(r["args"], r["split"]),
        do: assert(json(Logger.split_log_args(args)) == expected)

    for row <- r["logs"] do
      pid = start_supervised!({Axiom, options([])}, id: make_ref())
      owner = self()

      inner =
        Map.new(~w(trace debug info warn error)a, fn level ->
          {level, fn args -> send(owner, {:inner, [to_string(level) | args]}) end}
        end)

      sink = Logger.sink(pid, inner: inner, fields_mode: row["fieldsMode"])
      for [k | args] <- r["args"], do: sink.(String.to_existing_atom(k), args)
      Axiom.flush(pid)
      for args <- row["inner"], do: assert_received({:inner, ^args})
      batches(row["batches"])
      Axiom.shutdown(pid)
    end
  end

  test "zero shutdown deadline cancels in-flight delivery and accounts for waiting events" do
    owner = self()

    opts =
      Keyword.merge(options([]),
        max_batch_events: 1,
        plug: fn _ ->
          send(owner, :started)
          Process.sleep(:infinity)
        end
      )

    pid = start_supervised!({Axiom, opts})
    Axiom.ingest(pid, %{"event" => "one"})
    assert_receive :started, 1000
    Axiom.ingest(pid, %{"event" => "two"})
    Axiom.shutdown(pid, 0)
    assert %{queued: 2, dropped: 2, pending: 0, sent: 0} = Axiom.stats(pid)
  end
end
