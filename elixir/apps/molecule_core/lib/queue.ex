defmodule Molecule.Queue do
  @moduledoc "Queue handles bind receipts and subscriptions to the provider that created them."
  alias Molecule.Bond
  @callback send_message(GenServer.server(), String.t(), term()) :: {:ok, String.t()}
  @callback receive_message(GenServer.server(), String.t()) :: :empty | {:ok, term(), term()}
  @callback settle(GenServer.server(), term(), :ack | :nack | :failure) :: :ok | {:error, term()}
  @callback open(GenServer.server(), String.t(), keyword()) :: term()
  @callback publish(GenServer.server(), term(), map()) :: String.t()
  @callback take(GenServer.server(), term(), keyword()) :: list() | :closed
  @callback manage(GenServer.server(), term()) :: term()
  defstruct [:name, :server, :module, :key]
  def expect, do: Bond.expect("queue")
  def set_provider(mod, server), do: Bond.bond("queue", {mod, server})
  def has_provider?, do: Bond.bonded?("queue")

  def provider!,
    do:
      Bond.get("queue") ||
        raise(ArgumentError, "Queue provider not configured. Call setProvider() first.")

  def send_message(queue, body), do: dispatch(:send_message, [queue, body])
  def receive_message(queue), do: dispatch(:receive_message, [queue])
  def ack(%{ack: f}), do: f.()
  def ack(receipt), do: dispatch(:settle, [receipt, :ack])
  def nack(%{nack: f}), do: f.()
  def nack(receipt), do: dispatch(:settle, [receipt, :nack])

  defp dispatch(fun, args) do
    {mod, server} = provider!()
    apply(mod, fun, [server | args])
  end

  def queue(%__MODULE__{} = q), do: q
  def queue(name), do: create_queue(name)

  def create_queue(name, opts \\ []) do
    {mod, pid} = provider!()
    %__MODULE__{name: name, module: mod, server: pid, key: mod.open(pid, name, opts)}
  end

  def list_queues, do: dispatch(:manage, [:list])
  def delete_queue(name), do: dispatch(:manage, [{:delete, name}])
  def close, do: dispatch(:manage, [:close])
  def size(name), do: manage(queue(name), :size)
  def purge(name), do: manage(queue(name), :purge)
  defp manage(q, op), do: q.module.manage(q.server, {op, q.key})

  def publish(name, message) do
    q = queue(name)
    q.module.publish(q.server, q.key, message)
  end

  def send_batch(name, messages), do: Enum.map(messages, &publish(name, &1))

  def receive_many(name, opts \\ []) do
    q = queue(name)

    case q.module.take(q.server, q.key, opts) do
      :closed -> []
      rows -> Enum.map(wrap(q, rows), &Map.delete(&1, :failed))
    end
  end

  defp wrap(q, rows) do
    for {row, receipt} <- rows do
      settle = fn action -> q.module.settle(q.server, receipt, action) end

      Map.merge(row, %{
        ack: fn -> settle.(:ack) end,
        nack: fn -> settle.(:nack) end,
        failed: fn -> settle.(:failure) end
      })
    end
  end

  def subscribe(name, handler, opts \\ []) do
    q = queue(name)
    owner = self()

    workers =
      for _ <- 1..Keyword.get(opts, :max_messages, 1)//1 do
        {:ok, worker} =
          Task.start(fn ->
            Process.monitor(owner)
            consume(q, handler, Keyword.merge(opts, max_messages: 1, wait_time_seconds: 0))
          end)

        worker
      end

    fn ->
      for worker <- workers, do: send(worker, :stop)
      :ok
    end
  end

  defp consume(q, handler, opts) do
    receive do
      :stop -> :ok
      {:DOWN, _, :process, _, _} -> :ok
    after
      0 ->
        case q.module.take(q.server, q.key, opts) do
          :closed ->
            :ok

          [] ->
            Process.sleep(10)
            consume(q, handler, opts)

          rows ->
            [message] = wrap(q, rows)

            try do
              handler.(Map.delete(message, :failed))
              message.ack.()
            rescue
              _ -> message.failed.()
            catch
              _, _ -> message.failed.()
            end

            consume(q, handler, opts)
        end
    end
  end
end

defmodule Molecule.Queue.Memory do
  use GenServer
  @behaviour Molecule.Queue
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def init(opts), do: {:ok, %{queues: %{}, order: [], opts: opts}}
  @impl true
  def open(pid, name, opts), do: GenServer.call(pid, {:open, name, opts})
  @impl true
  def manage(pid, op), do: GenServer.call(pid, op)
  @impl true
  def publish(pid, {name, _} = key, msg) do
    case GenServer.call(pid, {:publish, key, msg}) do
      :closed -> raise ArgumentError, ~s(Memory queue "#{name}" is closed)
      id -> id
    end
  end

  @impl true
  def send_message(pid, name, body), do: {:ok, publish(pid, open(pid, name, []), %{body: body})}
  @impl true
  def receive_message(pid, name) do
    case take(pid, open(pid, name, []), max_messages: 1) do
      [{row, receipt}] -> {:ok, row.body, receipt}
      _ -> :empty
    end
  end

  @impl true
  def take(pid, key, opts), do: poll(pid, key, opts, now() + ms(opts[:wait_time_seconds]))

  defp poll(pid, key, opts, deadline) do
    rows = GenServer.call(pid, {:take, key, opts})
    left = deadline - now()

    if rows == [] and left > 0 do
      Process.sleep(min(10, left))
      poll(pid, key, opts, deadline)
    else
      rows
    end
  end

  @impl true
  def settle(pid, receipt, action), do: GenServer.call(pid, {:settle, receipt, action})
  defp ms(v), do: round((v || 0) * 1000)
  defp now, do: System.monotonic_time(:millisecond)
  defp put(state, q), do: put_in(state, [:queues, q.name], q)

  defp ensure(state, name, opts) do
    if state.queues[name] do
      state
    else
      config = state.opts
      dlq = opts[:dead_letter_queue] || %{}
      timeout = opts[:visibility_timeout] || config[:visibility_timeout_seconds]

      q = %{
        name: name,
        key: {name, make_ref()},
        rows: [],
        dedup: %{},
        fifo: !!opts[:fifo],
        retention: opts[:message_retention_seconds],
        dlq: dlq[:name],
        limit: dlq[:max_receive_count] || config[:max_receive_count] || 3,
        timeout: if(timeout, do: ms(timeout), else: config[:visibility_timeout] || 30000)
      }

      put(%{state | order: state.order ++ [name]}, q)
    end
  end

  defp find(state, {name, _} = key) do
    case state.queues[name] do
      %{key: ^key} = q -> q
      _ -> nil
    end
  end

  defp enqueue(q, msg) do
    time = now()
    dedup = Map.reject(q.dedup, fn {_, {_, expires}} -> expires <= time end)
    token = if q.fifo and msg[:deduplicationId] not in [nil, ""], do: msg[:deduplicationId]

    case token && dedup[token] do
      {id, _} ->
        {id, q}

      _ ->
        id = msg[:id] || Ecto.UUID.generate()

        row = %{
          id: id,
          body: msg.body,
          attributes: msg[:attributes],
          groupId: msg[:groupId],
          sentTimestamp: DateTime.utc_now(:millisecond),
          sent: time,
          visible: time + ms(msg[:delaySeconds]),
          lease: nil,
          receiptHandle: nil,
          receiveCount: 0
        }

        next = if token, do: Map.put(dedup, token, {id, time + 300_000}), else: dedup
        {id, %{q | rows: q.rows ++ [row], dedup: next}}
    end
  end

  @impl true
  def handle_call({:open, name, opts}, _, state) do
    state = ensure(state, name, opts)
    {:reply, state.queues[name].key, state}
  end

  def handle_call(:list, _, s), do: {:reply, s.order, s}
  def handle_call(:close, _, s), do: {:reply, :ok, %{s | order: [], queues: %{}}}

  def handle_call({:delete, name}, _, s),
    do:
      {:reply, :ok, %{s | order: List.delete(s.order, name), queues: Map.delete(s.queues, name)}}

  def handle_call({:size, key}, _, s),
    do: {:reply, length(Access.get(find(s, key), :rows) || []), s}

  def handle_call({:purge, key}, _, s) do
    next = if q = find(s, key), do: put(s, %{q | rows: []}), else: s
    {:reply, :ok, next}
  end

  def handle_call({:publish, key, msg}, _, s) do
    if q = find(s, key) do
      {id, next} = enqueue(q, msg)
      {:reply, id, put(s, next)}
    else
      {:reply, :closed, s}
    end
  end

  def handle_call({:take, key, opts}, _, s) do
    if q = find(s, key) do
      {rows, next, dead} = lease(q, opts)
      state = put(s, next)

      state =
        if q.dlq && q.dlq != q.name do
          Enum.reduce(dead, state, fn msg, acc ->
            acc = ensure(acc, q.dlq, [])
            {_, updated} = enqueue(acc.queues[q.dlq], msg)
            put(acc, updated)
          end)
        else
          state
        end

      {:reply, rows, state}
    else
      {:reply, :closed, s}
    end
  end

  def handle_call({:settle, {key, receipt}, action}, _, s) do
    if q = find(s, key) do
      delay =
        if action == :failure,
          do: s.opts[:handler_failure_redelivery_delay_seconds] || 1,
          else: s.opts[:redelivery_delay_seconds]

      rows =
        Enum.flat_map(q.rows, fn row ->
          cond do
            row.receiptHandle != receipt -> [row]
            action == :ack -> []
            true -> [%{row | lease: nil, visible: now() + ms(delay)}]
          end
        end)

      {:reply, :ok, put(s, %{q | rows: rows})}
    else
      {:reply, :ok, s}
    end
  end

  defp active?(row, time), do: is_integer(row.lease) and row.lease > time

  defp lease(q, opts) do
    time = now()
    timeout = if opts[:visibility_timeout], do: ms(opts[:visibility_timeout]), else: q.timeout
    groups = for m <- q.rows, q.fifo and active?(m, time), into: MapSet.new(), do: m.groupId || ""
    initial = {[], [], [], groups, Keyword.get(opts, :max_messages, 10)}

    {stored, received, dead, _, _} =
      Enum.reduce(q.rows, initial, fn row, {acc, got, d, blocked, left} ->
        group = row.groupId || ""

        cond do
          left <= 0 or active?(row, time) ->
            {[row | acc], got, d, blocked, left}

          q.retention && row.sent + ms(q.retention) <= time ->
            {acc, got, d, blocked, left}

          q.fifo and MapSet.member?(blocked, group) ->
            {[row | acc], got, d, blocked, left}

          true ->
            next = if q.fifo, do: MapSet.put(blocked, group), else: blocked

            cond do
              row.visible > time ->
                {[row | acc], got, d, next, left}

              row.receiveCount >= q.limit ->
                {acc, got, [row | d], next, left}

              true ->
                id = Ecto.UUID.generate()

                leased = %{
                  row
                  | lease: time + timeout,
                    receiveCount: row.receiveCount + 1,
                    receiptHandle: id
                }

                msg =
                  leased
                  |> Map.take([
                    :id,
                    :body,
                    :attributes,
                    :sentTimestamp,
                    :receiveCount,
                    :receiptHandle
                  ])
                  |> Map.reject(fn {k, v} -> k == :attributes and is_nil(v) end)

                {[leased | acc], [{msg, {q.key, id}} | got], d, next, left - 1}
            end
        end
      end)

    {Enum.reverse(received), %{q | rows: Enum.reverse(stored)}, Enum.reverse(dead)}
  end
end

defmodule Molecule.Queue.RabbitMQ do
  @behaviour Molecule.Queue
  use GenServer
  alias AMQP.{Basic, Channel, Connection, Queue}
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def init(opts) do
    s = %{
      url: Keyword.fetch!(opts, :url),
      connection: nil,
      channel: nil,
      queues: [],
      leased: MapSet.new(),
      timer: nil,
      attempt: 0,
      closed: false
    }

    {:ok, connect(s)}
  end

  def ping(pid), do: GenServer.call(pid, :ping)

  def register_lifecycle(pid) do
    Molecule.Lifecycle.register(:readiness, %{
      name: "rabbitmq",
      critical: false,
      timeout_ms: 2500,
      description: "The broker accepts queue declarations",
      check: fn -> ping(pid) end
    })

    Molecule.Lifecycle.register(:shutdown, %{name: "rabbitmq", run: fn -> manage(pid, :close) end})
  end

  defp connect(s) do
    case Connection.open(s.url) do
      {:ok, conn} ->
        try do
          {:ok, ch} = Channel.open(conn)
          :ok = AMQP.Confirm.select(ch)
          for {name, opts} <- s.queues, do: declare(ch, name, opts)
          Process.monitor(ch.pid)
          Process.monitor(conn.pid)
          %{s | channel: ch, connection: conn, attempt: 0, timer: nil}
        catch
          _, _ ->
            close_connection(conn)
            retry(s)
        end

      _ ->
        retry(s)
    end
  catch
    _, _ -> retry(s)
  end

  defp close_connection(nil), do: :ok

  defp close_connection(conn) do
    if Process.alive?(conn.pid), do: Connection.close(conn)
  catch
    _, _ -> :ok
  end

  defp retry(s) do
    close_connection(s.connection)
    delay = min(30000, 1000 * Integer.pow(2, min(s.attempt, 5)))

    %{
      s
      | connection: nil,
        channel: nil,
        leased: MapSet.new(),
        timer: Process.send_after(self(), :retry, delay),
        attempt: s.attempt + 1
    }
  end

  @impl true
  def handle_info(:retry, %{closed: false, channel: nil} = s), do: {:noreply, connect(s)}

  def handle_info({:DOWN, _, :process, pid, _}, %{closed: false} = s)
      when pid == s.channel.pid or pid == s.connection.pid,
      do: {:noreply, retry(s)}

  def handle_info(_, s), do: {:noreply, s}
  @impl true
  def terminate(_, s), do: close_connection(s.connection)

  defp call(pid, msg) do
    case GenServer.call(pid, msg, 15000) do
      {:broker_error, reason} -> raise "RabbitMQ #{reason}"
      value -> value
    end
  end

  @impl true
  def open(pid, name, opts), do: call(pid, {:open, name, opts})
  @impl true
  def manage(pid, op), do: call(pid, op)
  @impl true
  def publish(pid, name, msg),
    do: call(pid, {:publish, name, Jason.encode!(msg.body), Map.drop(msg, [:body])})

  @impl true
  def send_message(pid, name, body), do: {:ok, publish(pid, open(pid, name, []), %{body: body})}
  @impl true
  def take(pid, name, opts),
    do: call(pid, {:take, name, Keyword.get(opts, :max_messages, 10)})

  @impl true
  def receive_message(pid, name) do
    case take(pid, open(pid, name, []), max_messages: 1) do
      [{row, receipt}] -> {:ok, row.body, receipt}
      _ -> :empty
    end
  end

  @impl true
  def settle(pid, receipt, action), do: call(pid, {:settle, receipt, action})

  defp declare(channel, name, opts) do
    args =
      if opts[:message_retention_seconds],
        do: [{"x-message-ttl", round(opts[:message_retention_seconds] * 1000)}],
        else: []

    args =
      if opts[:max_message_size],
        do: [{"x-max-length-bytes", opts[:max_message_size]} | args],
        else: args

    args =
      if dlq = opts[:dead_letter_queue],
        do: [{"x-dead-letter-exchange", ""}, {"x-dead-letter-routing-key", dlq[:name]} | args],
        else: args

    {:ok, _} = Queue.declare(channel, name, durable: true, arguments: args)
  end

  @impl true
  def handle_call(:list, _, s), do: {:reply, Enum.map(s.queues, &elem(&1, 0)), s}

  def handle_call(:close, _, s) do
    if s.timer, do: Process.cancel_timer(s.timer)
    close_connection(s.connection)

    {:reply, :ok,
     %{
       s
       | closed: true,
         connection: nil,
         channel: nil,
         timer: nil,
         queues: [],
         leased: MapSet.new()
     }}
  end

  def handle_call(:ping, _, %{channel: nil} = s), do: {:reply, {:error, :disconnected}, s}

  def handle_call({:settle, _, _}, _, %{channel: nil} = s),
    do: {:reply, {:error, :stale_receipt}, s}

  def handle_call({:take, _, _}, _, %{closed: true} = s), do: {:reply, :closed, s}
  def handle_call(_, _, %{closed: true} = s), do: {:reply, {:broker_error, :closed}, s}
  def handle_call({:take, _, _}, _, %{channel: nil} = s), do: {:reply, [], s}

  def handle_call({:open, name, opts}, _, %{channel: nil} = s) do
    opts = if opts == [], do: options(s, name), else: opts
    {:reply, name, %{s | queues: List.keystore(s.queues, name, 0, {name, opts})}}
  end

  def handle_call(_, _, %{channel: nil} = s), do: {:reply, {:broker_error, :disconnected}, s}

  def handle_call(op, from, s) do
    operation(op, from, s)
  catch
    _, _ ->
      reply =
        case op do
          {:take, _, _} -> []
          {:settle, _, _} -> {:error, :stale_receipt}
          :ping -> {:error, :disconnected}
          _ -> {:broker_error, :operation_failed}
        end

      {:reply, reply, retry(s)}
  end

  defp options(s, name), do: elem(List.keyfind(s.queues, name, 0, {name, []}), 1)

  defp operation(:ping, _, s) do
    {:ok, _} =
      Queue.declare(s.channel, "molecule:readiness-probe", durable: false, auto_delete: true)

    {:reply, :ok, s}
  end

  defp operation({:open, name, opts}, _, s) do
    if !List.keymember?(s.queues, name, 0) or opts != [] do
      declare(s.channel, name, opts)
      {:reply, name, %{s | queues: List.keystore(s.queues, name, 0, {name, opts})}}
    else
      {:reply, name, s}
    end
  end

  defp operation({:delete, name}, _, s) do
    declare(s.channel, name, options(s, name))
    {:ok, _} = Queue.delete(s.channel, name)
    {:reply, :ok, %{s | queues: List.keydelete(s.queues, name, 0)}}
  end

  defp operation({:size, name}, _, s), do: {:reply, Queue.message_count(s.channel, name), s}

  defp operation({:purge, name}, _, s) do
    {:ok, _} = Queue.purge(s.channel, name)
    {:reply, :ok, s}
  end

  defp operation({:publish, name, body, msg}, _, s) do
    declare(s.channel, name, options(s, name))
    id = msg[:id] || Ecto.UUID.generate()
    seconds = msg[:delaySeconds] || 0

    destination =
      if seconds > 0 do
        queue = "#{name}.delay.#{round(seconds * 1000)}"

        declare(s.channel, queue,
          message_retention_seconds: seconds,
          dead_letter_queue: %{name: name}
        )

        queue
      else
        name
      end

    headers = if msg[:attributes], do: Map.to_list(msg[:attributes]), else: :undefined

    :ok =
      Basic.publish(s.channel, "", destination, body,
        persistent: true,
        message_id: id,
        headers: headers
      )

    true = AMQP.Confirm.wait_for_confirms(s.channel, {4000, :millisecond})
    {:reply, id, s}
  end

  defp operation({:take, name, max}, _, s) do
    if List.keymember?(s.queues, name, 0) do
      rows =
        Enum.reduce_while(1..max//1, [], fn _, acc ->
          case Basic.get(s.channel, name) do
            {:empty, _} ->
              {:halt, acc}

            {:ok, body, m} ->
              receipt = {s.channel.pid, m.delivery_tag, m.redelivered}
              tag = to_string(m.delivery_tag)
              headers = if is_list(m.headers), do: decode_headers(m.headers), else: %{}

              count =
                case headers && headers["x-death"] do
                  [first | _] -> first["count"] || 1
                  _ -> 1
                end

              row = %{
                body: decode(body),
                id: if(is_binary(m.message_id), do: m.message_id, else: tag),
                receiptHandle: tag,
                receiveCount: count
              }

              row = if headers, do: Map.put(row, :attributes, headers), else: row

              row =
                if is_integer(m.timestamp),
                  do: Map.put(row, :sentTimestamp, DateTime.from_unix!(m.timestamp)),
                  else: row

              {:cont, [{row, receipt} | acc]}
          end
        end)

      leased = Enum.reduce(rows, s.leased, fn {_, r}, acc -> MapSet.put(acc, r) end)
      {:reply, Enum.reverse(rows), %{s | leased: leased}}
    else
      {:reply, :closed, s}
    end
  end

  defp operation({:settle, {pid, tag, redelivered} = receipt, action}, _, s)
       when pid == s.channel.pid do
    if MapSet.member?(s.leased, receipt) do
      case action do
        :ack -> Basic.ack(s.channel, tag)
        _ -> Basic.nack(s.channel, tag, requeue: action != :failure or !redelivered)
      end
    end

    {:reply, :ok, %{s | leased: MapSet.delete(s.leased, receipt)}}
  end

  defp operation({:settle, _, _}, _, s), do: {:reply, {:error, :stale_receipt}, s}
  defp decode_headers(rows), do: Map.new(rows, fn {k, t, v} -> {k, decode_value({t, v})} end)
  defp decode_value({:array, values}), do: Enum.map(values, &decode_value/1)
  defp decode_value({:table, rows}), do: decode_headers(rows)
  defp decode_value({:timestamp, v}), do: DateTime.from_unix!(v)
  defp decode_value({_, v}), do: v

  def decode(body) do
    case Jason.decode(body) do
      {:ok, value} -> value
      _ -> body
    end
  end
end
