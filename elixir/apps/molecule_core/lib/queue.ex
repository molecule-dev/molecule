defmodule Molecule.Queue do
  @moduledoc "Queue operations on a supervised provider selected by the application."
  @callback send_message(GenServer.server(), String.t(), term()) :: {:ok, String.t()}
  @callback receive_message(GenServer.server(), String.t()) :: :empty | {:ok, term(), term()}
  @callback settle(GenServer.server(), term(), :ack | :nack) :: :ok

  def send_message(queue, body), do: dispatch(:send_message, [queue, body])
  def receive_message(queue), do: dispatch(:receive_message, [queue])
  def ack(receipt), do: dispatch(:settle, [receipt, :ack])
  def nack(receipt), do: dispatch(:settle, [receipt, :nack])

  defp dispatch(fun, args) do
    {mod, server} = Molecule.Bond.fetch!("queue")
    apply(mod, fun, [server | args])
  end
end

defmodule Molecule.Queue.Memory do
  @behaviour Molecule.Queue
  use GenServer
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def init(opts),
    do: {:ok, %{queues: %{}, leased: %{}, timeout: Keyword.get(opts, :visibility_timeout, 30000)}}

  @impl true
  def send_message(server, queue, body), do: GenServer.call(server, {:send, queue, body})
  @impl true
  def receive_message(server, queue), do: GenServer.call(server, {:receive, queue})
  @impl true
  def settle(server, receipt, action), do: GenServer.call(server, {action, receipt})

  @impl true
  def handle_call({:send, queue, body}, _, state) do
    id = Ecto.UUID.generate()
    {:reply, {:ok, id}, push(state, queue, {id, body})}
  end

  def handle_call({:receive, queue}, _, state) do
    case :queue.out(Map.get(state.queues, queue, :queue.new())) do
      {:empty, _} ->
        {:reply, :empty, state}

      {{:value, {_, body} = message}, rest} ->
        receipt = make_ref()
        timer = Process.send_after(self(), {:expire, receipt}, state.timeout)
        leased = Map.put(state.leased, receipt, {queue, message, timer})

        {:reply, {:ok, body, receipt},
         %{state | queues: Map.put(state.queues, queue, rest), leased: leased}}
    end
  end

  def handle_call({action, receipt}, _, state), do: {:reply, :ok, release(state, action, receipt)}
  @impl true
  def handle_info({:expire, receipt}, state), do: {:noreply, release(state, :nack, receipt)}

  defp release(state, action, receipt) do
    case Map.pop(state.leased, receipt) do
      {nil, _} ->
        state

      {{queue, message, timer}, leased} ->
        Process.cancel_timer(timer)
        next = %{state | leased: leased}
        if action == :nack, do: push(next, queue, message), else: next
    end
  end

  defp push(state, key, message) do
    queue = :queue.in(message, Map.get(state.queues, key, :queue.new()))
    %{state | queues: Map.put(state.queues, key, queue)}
  end
end

defmodule Molecule.Queue.RabbitMQ do
  @behaviour Molecule.Queue
  use GenServer
  alias AMQP.{Basic, Channel, Connection, Queue}
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def init(opts) do
    with {:ok, connection} <- Connection.open(Keyword.fetch!(opts, :url)),
         {:ok, channel} <- Channel.open(connection) do
      Process.monitor(channel.pid)
      {:ok, {connection, channel}}
    else
      {:error, _} -> {:stop, :broker_unavailable}
    end
  end

  @impl true
  def handle_info({:DOWN, _, :process, _, _}, state), do: {:stop, :channel_closed, state}
  @impl true
  def terminate(_, {connection, _}), do: Connection.close(connection)
  @impl true
  def send_message(server, queue, body),
    do: GenServer.call(server, {:send, queue, Jason.encode!(body)})

  @impl true
  def receive_message(server, queue), do: GenServer.call(server, {:receive, queue})
  @impl true
  def settle(server, receipt, action), do: GenServer.call(server, {:settle, receipt, action})

  @impl true
  def handle_call({:send, name, body}, _, {_, channel} = state) do
    {:ok, _} = Queue.declare(channel, name, durable: true)
    id = Ecto.UUID.generate()

    :ok =
      Basic.publish(channel, "", name, body,
        persistent: true,
        message_id: id,
        content_type: "application/json",
        timestamp: System.system_time(:second)
      )

    {:reply, {:ok, id}, state}
  end

  def handle_call({:receive, name}, _, {_, channel} = state) do
    {:ok, _} = Queue.declare(channel, name, durable: true)

    result =
      case Basic.get(channel, name) do
        {:empty, _} ->
          :empty

        {:ok, body, meta} ->
          {:ok, Molecule.Queue.RabbitMQ.decode(body), {channel.pid, meta.delivery_tag}}
      end

    {:reply, result, state}
  end

  def handle_call({:settle, {pid, tag}, action}, _, {_, channel} = state)
      when pid == channel.pid do
    result =
      if action == :ack,
        do: Basic.ack(channel, tag),
        else: Basic.nack(channel, tag, requeue: true)

    {:reply, result, state}
  end

  def handle_call({:settle, _, _}, _, state), do: {:reply, {:error, :stale_receipt}, state}

  def decode(body) do
    case Jason.decode(body) do
      {:ok, value} -> value
      _ -> body
    end
  end
end
