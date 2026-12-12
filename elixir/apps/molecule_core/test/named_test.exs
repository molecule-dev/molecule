defmodule Molecule.NamedTest do
  use ExUnit.Case
  alias Molecule.{Bond, Wearable, Notifications, InstanceLeadership, EmailsInbound}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/named.mjs", __DIR__)])
    %{npm: Jason.decode!(raw)}
  end

  setup do
    on_exit(fn ->
      for t <- ~w(logger wearable notifications instance-leadership emails-inbound) do
        Bond.unbond_all(t)
        Bond.unexpect(t)
      end
    end)
  end

  defp json(v), do: v |> Jason.encode!() |> Jason.decode!()
  defp failure(f), do: assert_raise(ArgumentError, f).message

  test "published wearable named lookup, replacement, removal and insertion order", %{npm: npm} do
    rows =
      for {name, i} <- Enum.with_index(~w(z alpha z other)) do
        Wearable.set_provider(name, %{name: name, v: i})
        [Wearable.get_provider(name), Wearable.has_provider?(name), Wearable.list_providers()]
      end

    Bond.unbond("wearable", "alpha")

    assert json([
             rows,
             Wearable.get_optional_provider("alpha"),
             Wearable.has_provider?("alpha"),
             Wearable.list_providers(),
             failure(fn -> Wearable.get_provider("alpha") end)
           ]) == npm["wearable"]
  end

  defmodule Sink do
    def send("z", msg), do: %{success: true, echo: msg, channel: "overridden"}
    def send("alpha", _), do: %{success: false, error: "queue full"}
    def send("other", _), do: raise("offline")
  end

  test "published notification fanout preserves ordering, shared time and isolated failures", %{
    npm: npm
  } do
    Bond.bond(
      "logger",
      Map.new([:warn, :error], fn level ->
        {level, fn m -> send(self(), {:log, [level, m]}) end}
      end)
    )

    refute Notifications.has_provider?()
    assert Notifications.notify_all(%{}) == []

    for name <- ~w(z alpha other) do
      Notifications.set_provider(name, {Sink, name})
      assert Notifications.get_provider(name) == {Sink, name}
      assert Notifications.all()[name] == {Sink, name}
    end

    assert Notifications.has_provider?()
    rows = Notifications.notify_all(%{message: "hello"})
    assert [time] = Enum.uniq(Enum.map(rows, & &1.sentAt))
    assert {:ok, _, 0} = DateTime.from_iso8601(time)

    logs =
      for _ <- 1..3 do
        assert_received {:log, row}
        row
      end

    assert json([Enum.map(rows, &Map.delete(&1, :sentAt)), logs]) == npm["notifications"]
  end

  def state(_), do: if(is_leader(nil), do: "leader", else: "follower")
  def is_leader(_), do: Process.get(:active, false)
  def acquire(_, %{ready: r}), do: Process.put(:active, r)
  def release(_), do: Process.delete(:active)

  test "published leadership defaults and acquisition lifecycle", %{npm: npm} do
    api = InstanceLeadership
    capture = fn -> [api.has_provider?(), api.leader?(), api.leadership_state()] end
    initial = capture.()
    api.release_leadership()
    missing = failure(&api.get_provider/0)
    api.set_provider({__MODULE__, []})
    assert api.get_provider() == {__MODULE__, []}
    api.acquire_leadership(%{ready: true})
    active = capture.()
    api.release_leadership()
    assert [initial, missing, active, capture.()] == npm["leader"]
  end

  defmodule Mail do
    def parse_webhook_payload(_, headers, body), do: %{headers: headers, body: body}
    def verify_signature(_, headers, body), do: headers.signature == body
  end

  defdelegate parse_webhook_payload(opts, h, b), to: Mail
  defdelegate verify_signature(opts, h, b), to: Mail
  def supports_reply(mode), do: mode == :on
  def reply_to(_, mail, reply), do: %{mail: mail, reply: reply}

  test "published inbound email payload, signatures and reply capabilities", %{npm: npm} do
    api = EmailsInbound
    missing = failure(&api.get_provider/0)
    api.expect()
    assert_raise ArgumentError, &Bond.validate!/0

    rows =
      for provider <- [{Mail, []}, {__MODULE__, :off}, {__MODULE__, :on}] do
        api.set_provider(provider)
        assert :ok = Bond.validate!()
        assert api.has_provider?()
        assert api.get_provider() == provider
        h = %{signature: "value"}
        mail = api.parse_webhook_payload(h, "value")
        reply = fn -> api.reply_to(mail, %{body: "OK"}) end

        [
          mail,
          api.verify_signature(h, "value"),
          api.verify_signature(h, "bad"),
          api.supports_reply?(),
          if(api.supports_reply?(), do: reply.(), else: failure(reply))
        ]
      end

    assert json([missing | rows]) == npm["email"]
  end
end
