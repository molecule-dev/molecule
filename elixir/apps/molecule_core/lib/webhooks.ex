defmodule Molecule.Webhook.Capture do
  @behaviour Molecule.Webhook
  alias Molecule.Capture
  defp id, do: "captured-" <> Ecto.UUID.generate()
  @impl true
  def register(opts, url, events, options) do
    if real = opts[:real],
      do: Capture.invoke(real, :register, [url, events, options]),
      else: %{
        id: id(),
        url: url,
        events: events,
        secret: options["secret"] || "",
        active: true,
        createdAt: Capture.now()
      }
  end

  @impl true
  def unregister(opts, key),
    do: if(opts[:real], do: Capture.invoke(opts[:real], :unregister, [key]), else: :ok)

  @impl true
  def list(opts), do: if(opts[:real], do: Capture.invoke(opts[:real], :list, []), else: [])
  @impl true
  def get_delivery_log(opts, key, page),
    do: if(opts[:real], do: Capture.invoke(opts[:real], :get_delivery_log, [key, page]), else: [])

  @impl true
  def retry(opts, key),
    do: if(opts[:real], do: Capture.invoke(opts[:real], :retry, [key]), else: result(id(), key))

  defp result(hook, key),
    do: %{webhookId: hook, deliveryId: key, status: 200, success: true, duration: 0}

  @impl true
  def dispatch(opts, event, payload) do
    record = %{
      type: "webhook",
      recipient: event,
      summary: "Webhook dispatch: " <> event,
      payload: %{event: event, payload: payload}
    }

    Capture.dispatch(opts[:real], :dispatch, [event, payload], record, fn hook ->
      [result(hook, id())]
    end)
  end
end

defmodule Molecule.Webhook.Transport do
  @moduledoc "Outbound delivery with a validated IP, authenticated TLS and no redirect following."
  alias Mint.HTTP

  def post(url, headers, body, timeout) do
    task =
      Task.Supervisor.async_nolink(Molecule.Webhook.Tasks, fn ->
        request(url, headers, body, timeout)
      end)

    case Task.yield(task, timeout) || Task.shutdown(task, :brutal_kill) do
      {:ok, status} -> status
      _ -> 0
    end
  end

  defp request(url, headers, body, timeout) do
    with {:ok, %URI{scheme: s, host: h, userinfo: nil} = u}
         when s in ~w(https http) and is_binary(h) <- URI.new(url),
         %{"address" => ip} <- Molecule.Uptime.resolve(h),
         {:ok, addr} <- :inet.parse_strict_address(String.to_charlist(ip)),
         {:ok, conn} <-
           HTTP.connect(if(s == "https", do: :https, else: :http), addr, u.port,
             hostname: h,
             protocols: [:http1],
             mode: :passive,
             transport_opts: [timeout: timeout]
           ) do
      try do
        target = (u.path || "/") <> if(u.query, do: "?" <> u.query, else: "")

        safe =
          for {k, v} <- headers,
              String.downcase(k) not in ~w(host connection content-length transfer-encoding upgrade),
              do: {String.downcase(k), v}

        case HTTP.request(conn, "POST", target, safe, body) do
          {:ok, next, _} -> status(next, timeout)
          _ -> 0
        end
      after
        HTTP.close(conn)
      end
    else
      _ -> 0
    end
  rescue
    _ -> 0
  end

  defp status(conn, timeout) do
    case HTTP.recv(conn, 0, timeout) do
      {:ok, next, events} ->
        Enum.find_value(events, fn
          {:status, _, code} when code >= 200 -> code
          _ -> nil
        end) || status(next, timeout)

      _ ->
        0
    end
  end
end

defmodule Molecule.Webhook.Delivery do
  @moduledoc "Each provider owns registrations, ordered logs and a bounded pool of queue workers."
  use GenServer
  alias Molecule.{Webhook, Capture}
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  @impl true
  def init(opts) do
    {:ok, %{opts: opts, registrations: [], log: [], pending: :queue.new(), active: %{}}}
  end

  def register(pid, url, events, options),
    do: GenServer.call(pid, {:register, url, events, options})

  def unregister(pid, key) do
    unless GenServer.call(pid, {:unregister, key}),
      do: raise(ArgumentError, ~s(Webhook "#{key}" does not exist.))

    :ok
  end

  def list(pid), do: GenServer.call(pid, :list)
  def get_delivery_log(pid, key, page), do: GenServer.call(pid, {:log, key, page})

  def dispatch(pid, event, payload) do
    {opts, registrations} = GenServer.call(pid, {:matching, event})
    jobs = Enum.map(registrations, &job(&1, event, payload, Ecto.UUID.generate()))

    if opts[:queue] do
      GenServer.call(pid, {:enqueue, jobs})
    else
      Task.Supervisor.async_stream_nolink(
        Molecule.Webhook.Tasks,
        jobs,
        &deliver(pid, &1, opts, 0),
        timeout: :infinity
      )
      |> Enum.map(fn {:ok, r} -> r end)
    end
  end

  def retry(pid, key) do
    case GenServer.call(pid, {:retry, key}) do
      nil ->
        raise ArgumentError, ~s(Delivery "#{key}" does not exist.)

      {nil, row, _} ->
        raise ArgumentError, ~s(Webhook "#{row.webhookId}" no longer exists.)

      {hook, row, opts} ->
        next = job(hook, row.event, row.payload, row[:deliveryKey])

        if opts[:queue],
          do: hd(GenServer.call(pid, {:enqueue, [next]})),
          else: deliver(pid, put_in(next.hook.retries, 0), opts, 0)
    end
  end

  defp job(hook, event, payload, key),
    do: %{
      hook: hook,
      event: event,
      payload: payload,
      key: key,
      id: Ecto.UUID.generate(),
      created: Capture.now()
    }

  defp public(hook), do: Map.drop(hook, [:headers, :retries])
  @impl true
  def handle_call({:register, url, events, options}, _, s) do
    default = if s.opts[:queue], do: s.opts[:max_retries] || 5, else: s.opts[:retry_count] || 3

    hook = %{
      id: Ecto.UUID.generate(),
      url: url,
      events: events,
      secret: options["secret"] || Ecto.UUID.generate(),
      active: true,
      createdAt: Capture.now(),
      retries: options["retryCount"] || default,
      headers: options["headers"] || %{}
    }

    {:reply, public(hook), %{s | registrations: s.registrations ++ [hook]}}
  end

  def handle_call({:unregister, key}, _, s) do
    {matches, rest} = Enum.split_with(s.registrations, &(&1.id == key))
    {:reply, matches != [], %{s | registrations: rest}}
  end

  def handle_call(:list, _, s), do: {:reply, Enum.map(s.registrations, &public/1), s}

  def handle_call({:matching, event}, _, s),
    do: {:reply, {s.opts, Enum.filter(s.registrations, &(event in &1.events))}, s}

  def handle_call({:registered, key}, _, s),
    do: {:reply, Enum.any?(s.registrations, &(&1.id == key)), s}

  def handle_call({:record, row}, _, s), do: {:reply, :ok, %{s | log: [row | s.log]}}

  def handle_call({:log, key, page}, _, s) do
    rows =
      s.log
      |> Enum.filter(&(&1.webhookId == key))
      |> Enum.sort_by(& &1.createdAt, :desc)
      |> Enum.slice(page["offset"] || 0, page["limit"] || 50)

    {:reply, rows, s}
  end

  def handle_call({:retry, key}, _, s) do
    row = Enum.find(s.log, &(&1.id == key))
    result = if row, do: {Enum.find(s.registrations, &(&1.id == row.webhookId)), row, s.opts}
    {:reply, result, s}
  end

  def handle_call({:enqueue, jobs}, _, s) do
    results =
      for j <- jobs,
          do: %{webhookId: j.hook.id, deliveryId: j.id, status: 202, success: true, duration: 0}

    {:reply, results, start_jobs(%{s | pending: Enum.reduce(jobs, s.pending, &:queue.in/2)})}
  end

  defp start_jobs(s) do
    if map_size(s.active) < (s.opts[:concurrency] || 10) and not :queue.is_empty(s.pending) do
      {{:value, j}, rest} = :queue.out(s.pending)
      parent = self()
      opts = s.opts

      task =
        Task.Supervisor.async_nolink(Molecule.Webhook.Tasks, fn -> deliver(parent, j, opts, 0) end)

      start_jobs(%{s | pending: rest, active: Map.put(s.active, task.ref, task.pid)})
    else
      s
    end
  end

  @impl true
  def handle_info({ref, _}, s) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    {:noreply, start_jobs(%{s | active: Map.delete(s.active, ref)})}
  end

  def handle_info({:DOWN, ref, _, _, _}, s),
    do: {:noreply, start_jobs(%{s | active: Map.delete(s.active, ref)})}

  @impl true
  def terminate(_, s),
    do:
      Enum.each(
        Map.values(s.active),
        &Task.Supervisor.terminate_child(Molecule.Webhook.Tasks, &1)
      )

  defp deliver(pid, j, opts, attempt) do
    queued = opts[:queue]
    hook = j.hook
    body = Jason.encode!(j.payload)
    signature = :crypto.mac(:hmac, :sha256, hook.secret, body) |> Base.encode16(case: :lower)

    headers = %{
      "content-type" => "application/json",
      "x-webhook-event" => j.event,
      (opts[:signature_header] || "x-webhook-signature") => signature
    }

    headers = if queued, do: headers, else: Map.put(headers, "x-webhook-delivery-id", j.key)
    started = System.monotonic_time(:millisecond)

    status =
      if queued && !GenServer.call(pid, {:registered, hook.id}),
        do: 0,
        else: post(opts, hook.url, Map.merge(headers, hook.headers), body)

    duration = System.monotonic_time(:millisecond) - started
    success = status in 200..299
    id = if queued, do: j.id, else: Ecto.UUID.generate()

    row = %{
      id: id,
      webhookId: hook.id,
      event: j.event,
      payload: j.payload,
      status: status,
      success: success,
      duration: duration,
      createdAt: if(queued, do: j.created, else: Capture.now())
    }

    retry = not success and attempt < hook.retries

    if !queued or !retry,
      do:
        GenServer.call(
          pid,
          {:record, if(queued, do: row, else: Map.put(row, :deliveryKey, j.key))}
        )

    if retry do
      delay =
        if queued,
          do:
            min((opts[:base_delay] || 1000) * Integer.pow(2, attempt), opts[:max_delay] || 60000),
          else: opts[:retry_delay] || 1000

      Process.sleep(delay)
      deliver(pid, j, opts, attempt + 1)
    else
      %{webhookId: hook.id, deliveryId: id, status: status, success: success, duration: duration}
    end
  end

  defp post(opts, url, headers, body) do
    send = opts[:post] || (&Webhook.Transport.post/4)
    send.(url, headers, body, opts[:timeout] || 30000)
  rescue
    _ -> 0
  end
end

for {module, queued} <- [{Molecule.Webhook.HTTP, false}, {Molecule.Webhook.Queue, true}] do
  defmodule module do
    @behaviour Molecule.Webhook
    alias Molecule.Webhook.Delivery
    @queued queued
    def child_spec(opts), do: %{id: __MODULE__, start: {__MODULE__, :start_link, [opts]}}
    def start_link(opts), do: Delivery.start_link(Keyword.put(opts, :queue, @queued))
    @impl true
    defdelegate register(pid, url, events, options), to: Delivery
    @impl true
    defdelegate unregister(pid, key), to: Delivery
    @impl true
    defdelegate list(pid), to: Delivery
    @impl true
    defdelegate dispatch(pid, event, payload), to: Delivery
    @impl true
    defdelegate get_delivery_log(pid, key, page), to: Delivery
    @impl true
    defdelegate retry(pid, key), to: Delivery
  end
end
