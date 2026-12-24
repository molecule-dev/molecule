defmodule Molecule.QueueTest do
  use ExUnit.Case
  alias Molecule.Queue

  setup do
    on_exit(fn -> Molecule.Bond.unbond("queue") end)
  end

  test "memory queue leases and requeues unacknowledged messages" do
    pid = start_supervised!({Queue.Memory, []})
    Molecule.Bond.bond("queue", {Queue.Memory, pid})
    exercise("work")
  end

  @tag :live
  test "RabbitMQ requeues negatively acknowledged JSON deliveries" do
    url = "amqp://guest:guest@127.0.0.1:5672"
    pid = start_supervised!({Queue.RabbitMQ, url: url})
    Molecule.Bond.bond("queue", {Queue.RabbitMQ, pid})
    name = "contract-" <> Ecto.UUID.generate()

    try do
      exercise(name)
      {:ok, _} = Queue.send_message(name, %{"producer" => "Elixir"})
      {json, 0} = System.cmd("node", [Path.expand("../../../reference/queue.mjs", __DIR__), name])
      assert Jason.decode!(json) == %{"producer" => "Elixir"}
      assert {:ok, %{"producer" => "npm"}, receipt} = Queue.receive_message(name)
      assert :ok = Queue.ack(receipt)
    after
      {:ok, connection} = AMQP.Connection.open(url)
      {:ok, channel} = AMQP.Channel.open(connection)
      AMQP.Queue.delete(channel, name)
      AMQP.Connection.close(connection)
    end
  end

  @tag :live
  test "RabbitMQ preserves subscriptions and queue options across connection and channel loss, rejecting stale receipts" do
    alias Molecule.Queue.RabbitMQ
    pid = start_supervised!({RabbitMQ, url: "amqp://guest:guest@127.0.0.1:5672"})
    Queue.set_provider(RabbitMQ, pid)
    wait_for_recovery(pid, 100)
    assert :ok = RabbitMQ.ping(pid)
    name = "recover-" <> Ecto.UUID.generate()
    q = Queue.create_queue(name, message_retention_seconds: 45)
    Queue.publish(q, %{body: "redelivered"})
    [old] = Queue.receive_many(q)
    assert :ok = AMQP.Channel.close(:sys.get_state(pid).channel)
    wait_for_recovery(pid, 100)
    assert :ok = RabbitMQ.ping(pid)
    [new] = Queue.receive_many(q)
    assert old.id == new.id
    assert {:error, :stale_receipt} = Queue.ack(old)
    assert :ok = Queue.ack(new)
    owner = self()
    cancel = Queue.subscribe(q, fn row -> send(owner, {:got, row.body}) end)
    Queue.publish(q, %{body: "first"})
    assert_receive {:got, "first"}, 3000
    wait_for_ack(pid, 100)
    assert :ok = AMQP.Connection.close(:sys.get_state(pid).connection)
    wait_for_recovery(pid, 100)
    assert :ok = RabbitMQ.ping(pid)
    Queue.publish(q, %{body: "second"})
    assert_receive {:got, "second"}, 3000
    wait_for_ack(pid, 100)
    assert :ok = cancel.()
    assert :ok = Queue.delete_queue(name)
    assert :ok = Queue.delete_queue(name)
    assert :ok = Queue.close()
    assert {:error, :disconnected} = RabbitMQ.ping(pid)
    assert :sys.get_state(pid).timer == nil
    refute_received {:got, _}
  end

  defp wait_for_recovery(_, 0), do: flunk("RabbitMQ did not reconnect")

  defp wait_for_recovery(pid, n) do
    case :sys.get_state(pid).channel do
      nil ->
        Process.sleep(40)
        wait_for_recovery(pid, n - 1)

      ch ->
        if !Process.alive?(ch.pid), do: wait_for_recovery(pid, n - 1)
    end
  end

  defp wait_for_ack(_, 0), do: flunk("Delivery was not acknowledged")

  defp wait_for_ack(pid, n) do
    if MapSet.size(:sys.get_state(pid).leased) > 0 do
      Process.sleep(10)
      wait_for_ack(pid, n - 1)
    end
  end

  defp exercise(name) do
    value = %{"value" => [42, nil, true]}
    assert {:ok, id} = Queue.send_message(name, value)
    assert is_binary(id)
    assert {:ok, ^value, first} = Queue.receive_message(name)
    assert :empty = Queue.receive_message(name)
    assert :ok = Queue.nack(first)
    assert {:ok, ^value, second} = Queue.receive_message(name)
    assert first != second
    assert :ok = Queue.ack(second)
    assert :empty = Queue.receive_message(name)
  end
end
