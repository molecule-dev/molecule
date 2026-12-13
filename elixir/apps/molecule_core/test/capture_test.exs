defmodule Molecule.CaptureTest do
  use ExUnit.Case
  alias Molecule.{Activity, Sms, Channel, Email, Bond}

  setup_all do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/capture.mjs", __DIR__)])
    %{npm: Jason.decode!(raw)}
  end

  setup do
    Activity.set_sink({__MODULE__, self()})
    on_exit(fn -> for t <- ~w(activity-sink channel sms email), do: Bond.unbond_all(t) end)
  end

  def record(pid, event), do: Kernel.send(pid, {:event, event})
  def deliver(_, %{subject: "bad"}), do: raise("sensitive failure")
  def deliver(_, _), do: {:ok, %{accepted: ["x"], rejected: []}}
  def send(_, "bad", _, _), do: raise("offline")

  def send(_, to, _, _),
    do: %{id: "delivered", to: to, status: if(to == "fail", do: "failed", else: "sent")}

  def get_status(_, id), do: %{id: id, status: "delivered"}
  def name(_), do: "fixture"
  def send_message(_, _, %{text: "bad"}), do: raise("offline")
  def send_message(_, _, _), do: %{messageId: "sent"}
  def verify_webhook_signature(_, _, _), do: true
  def parse_inbound(_, data), do: %{payload: data}
  def list_supported_features(_), do: %{text: true}

  defp exercise("sms", opts) do
    Sms.set_provider(Sms.Capture, opts)

    [
      Sms.send_bulk([
        %{to: "one", message: "Hi", options: %{from: "me"}},
        %{to: "fail", message: "Bye"},
        %{to: "bad", message: "No"}
      ]),
      Sms.get_status("sample")
    ]
  end

  defp exercise("channel", opts) do
    Channel.set_provider({Channel.Capture, opts})
    {mod, config} = Channel.provider!()

    result = [
      mod.name(config),
      mod.send_message(config, "one", %{text: "Hi"}),
      mod.verify_webhook_signature(config, %{}, "body"),
      mod.parse_inbound(config, %{v: 1}),
      mod.list_supported_features(config)
    ]

    if opts[:real],
      do:
        assert_raise(RuntimeError, "offline", fn ->
          mod.send_message(config, "one", %{text: "bad"})
        end)

    result
  end

  defp exercise("emails", opts) do
    Email.set_transport({Email.Capture, opts})
    {:ok, result} = Email.send_mail(%{subject: "Hi", to: [%{address: "x"}, "y"], text: "test"})

    if opts[:real],
      do:
        assert_raise(RuntimeError, "sensitive failure", fn ->
          Email.send_mail(%{subject: "bad", to: "x"})
        end)

    result
  end

  for kind <- ~w(emails sms channel) do
    @kind kind
    test "published #{@kind} interception, forwarding and failure capture", %{npm: npm} do
      for {opts, ref} <- Enum.zip([[], [real: {__MODULE__, []}]], npm[@kind]) do
        result = exercise(@kind, opts)

        events =
          for _ <- ref["events"] do
            assert_received {:event, event}
            assert {:ok, _, 0} = DateTime.from_iso8601(event.timestamp)
            assert {:ok, _} = Ecto.UUID.cast(event.id)

            unless opts[:real],
              do:
                assert((event.result[:id] || event.result[:messageId]) == "captured-" <> event.id)

            event
          end

        refute_received {:event, _}

        actual =
          %{result: result, events: events}
          |> Jason.encode!()
          |> String.replace(~r/[0-9a-f]{8}-[0-9a-f-]{27}/, "UUID")
          |> String.replace(~r/\d{4}-\d\d-\d\dT[0-9:.]+Z/, "TIME")
          |> Jason.decode!()

        assert actual == ref
      end
    end
  end
end
