defmodule Molecule.AnalyticsTest do
  use ExUnit.Case
  alias Molecule.Analytics

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/analytics.mjs", __DIR__)])
    %{npm: Jason.decode!(raw)}
  end

  setup do
    Analytics.reset_throttle()

    on_exit(fn ->
      Molecule.Bond.unbond("analytics")
      Analytics.reset_throttle()
    end)
  end

  defp json(v), do: v |> Jason.encode!() |> Jason.decode!()

  defmodule Failing do
    def track(_, _), do: raise("offline")
  end

  def identify(pid, arg), do: send(pid, [:identify, arg])
  def track(pid, arg), do: send(pid, [:track, arg])
  def page(pid, arg), do: send(pid, [:page, arg])
  def group(pid, id, traits), do: send(pid, [:group, id, traits])
  def reset(pid), do: send(pid, [:reset])
  def flush(pid), do: send(pid, [:flush])

  defp exercise do
    Analytics.identify(%{userId: "demo"})
    Analytics.page(%{url: "x"})
    Analytics.track(%{name: "event"})
    Analytics.group("group", %{a: true})
    Analytics.group("group")
    Analytics.flush()
    Analytics.reset()
  end

  test "published analytics operations and throttled failure reports", %{npm: ref} do
    refute Analytics.has_provider?()
    assert_raise ArgumentError, ref["missing"], &Analytics.get_provider/0
    Analytics.set_provider({__MODULE__, self()})
    assert Analytics.has_provider?()
    assert Analytics.get_provider() == {__MODULE__, self()}
    exercise()

    for expected <- ref["calls"] do
      assert_received actual
      assert json(actual) == expected
    end

    for [time, args] <- ref["throttle"] do
      assert :ok =
               Analytics.track_bond_failure(
                 %{
                   bond: args["bond"],
                   operation: args["operation"],
                   error: args["error"],
                   detail: args["detail"]
                 },
                 time
               )
    end

    actual =
      for _ <- ref["failures"] do
        assert_receive [:track, _] = event, 2000
        json(event)
      end

    assert Enum.sort(actual) == Enum.sort(ref["failures"])
    refute_receive [:track, _]
    Analytics.set_provider({Failing, []})
    assert Analytics.flush() == :ok
    assert Analytics.reset() == :ok
    assert_raise ArgumentError, ref["unsupported"], fn -> Analytics.group("x") end
    assert_raise RuntimeError, "offline", fn -> Analytics.track(%{name: "test"}) end
    assert :ok = Analytics.track_bond_failure(%{bond: "a", operation: "test"})
  end

  test "published HTTP analytics requests and error callbacks", %{npm: ref} do
    pid = self()

    opts = [
      url: "https://metrics.test/",
      plug: {Req.Test, :metrics},
      on_error: fn error -> send(pid, {:error, error.message}) end
    ]

    Analytics.set_provider({Analytics.HTTP, opts})

    for {expected, index} <- Enum.with_index(ref["sent"]) do
      Req.Test.expect(:metrics, fn conn ->
        assert conn.method == "POST"
        assert Plug.Conn.request_url(conn) == "https://metrics.test/"
        assert Plug.Conn.get_req_header(conn, "content-type") == ["application/json"]
        {:ok, bytes, conn} = Plug.Conn.read_body(conn)
        {sent, body} = Map.pop(Jason.decode!(bytes), "sentAt")
        assert {:ok, _, 0} = DateTime.from_iso8601(sent)
        assert body == expected
        Plug.Conn.send_resp(conn, if(index == 1, do: 503, else: 200), "")
      end)
    end

    exercise()
    Req.Test.verify!()
    assert_received {:error, message}
    assert [message] == ref["errors"]
    assert :ok = Analytics.HTTP.track([url: ""], %{name: "ignored"})
  end
end
