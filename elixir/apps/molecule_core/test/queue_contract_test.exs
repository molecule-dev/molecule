defmodule Molecule.QueueContractTest do
  use ExUnit.Case
  alias Molecule.Queue
  defp json(v), do: Jason.decode!(Jason.encode!(v))

  defp project(row) do
    assert is_binary(row.receiptHandle)
    json(Map.take(row, [:id, :body, :attributes, :receiveCount]))
  end

  defp wait_empty(q, t) do
    if Queue.size(q) > 0 and t > 0 do
      Process.sleep(10)
      wait_empty(q, t - 1)
    else
      Queue.size(q)
    end
  end

  for {kind, mod, opts} <- [
        {"memory", Queue.Memory, [handler_failure_redelivery_delay_seconds: 0]},
        {"rabbitmq", Queue.RabbitMQ, [url: "amqp://guest:guest@127.0.0.1:5672"]}
      ] do
    @kind kind
    @mod mod
    @opts opts
    if kind == "rabbitmq", do: @tag(:live)

    test "published #{@kind} batch delivery, receipts, subscriptions and administration" do
      name = "queue-" <> Ecto.UUID.generate()

      {raw, 0} =
        System.cmd("node", [
          Path.expand("../../../reference/queue-contract.mjs", __DIR__),
          @kind,
          name
        ])

      n = Jason.decode!(raw)
      on_exit(fn -> Molecule.Bond.unbond("queue") end)
      refute Queue.has_provider?()
      assert_raise ArgumentError, n["missing"], &Queue.provider!/0
      pid = start_supervised!({@mod, @opts})
      Queue.set_provider(@mod, pid)
      assert Queue.has_provider?()
      assert Queue.provider!() == {@mod, pid}
      memory = @kind == "memory"

      opts =
        if memory,
          do: [fifo: true, dead_letter_queue: %{name: name <> "-dead", max_receive_count: 2}],
          else: []

      q = Queue.create_queue(name, opts)
      assert Queue.queue(name) == q

      a = %{
        id: "a",
        body: %{ok: true},
        groupId: "one",
        deduplicationId: "d",
        attributes: %{attempt: 1, tag: "local", ready: true}
      }

      assert Queue.publish(name, a) == n["id"]
      if memory, do: assert(Queue.publish(q, %{a | id: "duplicate"}) == n["duplicate"])

      assert Queue.send_batch(q, [
               %{id: "b", body: "second", groupId: "one"},
               %{id: "c", body: [3], groupId: "two"}
             ]) == n["batch"]

      assert Queue.size(q) == n["size"]
      [first, second] = rows = Queue.receive_many(name, max_messages: 2)
      assert Enum.map(rows, &project/1) == n["initial"]
      assert Queue.size(q) == n["pending"]
      assert :ok = Queue.nack(first)
      assert :ok = Queue.ack(second)
      [retry] = Queue.receive_many(q, max_messages: 1)
      assert project(retry) == n["retry"]
      assert :ok = first.ack.()
      assert :ok = retry.nack.()
      remaining = Queue.receive_many(q)
      assert Enum.map(remaining, &project/1) == n["remaining"]
      Enum.each(remaining, &Queue.ack/1)

      if memory do
        [dead] = Queue.receive_many(name <> "-dead")
        assert project(dead) == n["dead"]
        Queue.ack(dead)
      end

      assert Queue.list_queues() == n["names"]
      Queue.purge(q)
      assert Queue.size(q) == n["empty"]
      parent = self()

      stop =
        Queue.subscribe(name, fn row ->
          attempts = Process.get(:attempts, 0) + 1
          Process.put(:attempts, attempts)
          if attempts == 1, do: raise("retry")
          send(parent, {:received, [attempts, project(row)]})
        end)

      assert "job" = Queue.publish(q, %{id: "job", body: "work"})
      assert_receive {:received, sub}, 3000
      assert sub == n["sub"]
      stop.()
      assert wait_empty(q, 100) == n["after"]
      assert :ok = Queue.delete_queue(name)
      if memory, do: timers(q, name, n)
      assert :ok = Queue.close()
    end
  end

  defp timers(q, name, n) do
    assert_raise ArgumentError, n["closed"], fn -> Queue.publish(q, %{body: "closed"}) end
    assert Queue.receive_many(q) == n["deleted"]
    delayed = Queue.create_queue(name, visibility_timeout: 0.01)
    Queue.publish(delayed, %{id: "timer", body: 3, delaySeconds: 0.15})
    assert Queue.receive_many(delayed) == n["early"]
    [row] = Queue.receive_many(delayed, wait_time_seconds: 2)
    Process.sleep(30)
    [again] = Queue.receive_many(delayed)
    row.ack.()
    assert [project(row), project(again), Queue.size(delayed)] == n["wait"]
    again.ack.()
    expired = Queue.create_queue("expired", message_retention_seconds: 0)
    Queue.publish(expired, %{body: 1})
    assert Queue.receive_many(expired) == n["expired"]
  end
end
