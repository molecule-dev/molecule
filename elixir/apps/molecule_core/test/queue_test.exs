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
