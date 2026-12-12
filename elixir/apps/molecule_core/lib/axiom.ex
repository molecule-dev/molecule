defmodule Molecule.Axiom do
  @moduledoc "Bounded OTP event buffer for Axiom. One monitored delivery runs at a time."
  use GenServer
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  def ingest(pid, event), do: GenServer.call(pid, {:ingest, event})
  def flush(pid), do: GenServer.call(pid, :flush, :infinity)
  def shutdown(pid, deadline \\ 5000), do: GenServer.call(pid, {:shutdown, deadline}, :infinity)
  def stats(pid), do: GenServer.call(pid, :stats)
  def dataset(pid), do: GenServer.call(pid, :dataset)
  def enabled?(pid), do: dataset(pid) != nil
  def defined(m), do: Map.reject(m, fn {_, v} -> v in [nil, ""] end)

  def ingest_url(dataset, edge \\ nil) do
    name = URI.encode(dataset, &URI.char_unreserved?/1)

    case String.trim_trailing(String.trim(edge || ""), "/") do
      "" -> "https://api.axiom.co/v1/datasets/#{name}/ingest"
      base -> base <> "/v1/ingest/" <> name
    end
  end

  def retry_after_ms(raw) do
    text = String.trim(raw || "")

    if Regex.match?(~r/^\d+(\.\d+)?$/, text) do
      {s, ""} = Float.parse(text)
      min(60000, round(s * 1000))
    else
      case Req.Utils.parse_http_date(text) do
        {:ok, dt} ->
          min(
            60000,
            max(0, DateTime.to_unix(dt, :millisecond) - System.system_time(:millisecond))
          )

        _ ->
          nil
      end
    end
  end

  defp safe(%{__exception__: true} = e),
    do: %{name: inspect(e.__struct__), message: Exception.message(e)}

  defp safe(%DateTime{} = dt), do: DateTime.to_iso8601(dt)
  defp safe(m) when is_map(m), do: Map.new(m, fn {k, v} -> {k, safe(v)} end)
  defp safe(v) when is_list(v), do: Enum.map(v, &safe/1)
  defp safe(v), do: v

  def safe_stringify(v) do
    Jason.encode!(safe(v))
  rescue
    _ -> nil
  end

  @impl true
  def init(opts) do
    key = fn k, env -> String.trim(opts[k] || System.get_env("AXIOM_" <> env, "")) end
    token = key.(:token, "TOKEN")
    dataset = key.(:dataset, "DATASET")
    org = key.(:org_id, "ORG_ID")
    edge = key.(:edge_url, "EDGE_URL")
    headers = [{"authorization", "Bearer " <> token}, {"content-type", "application/x-ndjson"}]
    headers = if org == "", do: headers, else: [{"x-axiom-org-id", org} | headers]

    stamp =
      defined(
        Map.merge(
          %{
            "service" => opts[:service],
            "env" => opts[:env] || System.get_env("NODE_ENV"),
            "region" => opts[:region],
            "version" => opts[:version]
          },
          opts[:stamp] || %{}
        )
      )

    batch_bytes = max(1024, opts[:max_batch_bytes] || 1_000_000)

    args =
      Molecule.Services.connection(
        [
          method: :post,
          url: ingest_url(dataset, edge),
          headers: headers,
          receive_timeout: max(100, opts[:timeout_ms] || 10000),
          retry: false,
          redirect: false,
          decode_body: false
        ] ++ Keyword.take(opts, [:plug])
      )

    {:ok,
     %{
       dataset: if(token != "" and dataset != "", do: dataset),
       args: args,
       stamp: stamp,
       before: opts[:before_send],
       warn: opts[:warn],
       warnings: %{},
       closed: false,
       q: :queue.new(),
       bytes: 0,
       batch_bytes: batch_bytes,
       batch: min(10000, max(1, opts[:max_batch_events] || 500)),
       max_events: max(1, opts[:max_queue_events] || 10000),
       max_bytes: max(batch_bytes, opts[:max_queue_bytes] || 32_000_000),
       timer: nil,
       interval: max(50, opts[:flush_interval_ms] || 2000),
       base: max(1, opts[:retry_base_ms] || 500),
       retries: max(0, opts[:max_retries] || 4),
       active: nil,
       waiters: [],
       deadline: nil,
       stats: %{queued: 0, sent: 0, dropped: 0, pending: 0}
     }}
  end

  @impl true
  def handle_call(:stats, _, s), do: {:reply, s.stats, s}
  def handle_call(:dataset, _, s), do: {:reply, s.dataset, s}
  def handle_call({:ingest, _}, _, %{dataset: nil} = s), do: {:reply, :ok, s}

  def handle_call({:ingest, _}, _, %{closed: true} = s),
    do: {:reply, :ok, drop(s, :closed, "an event arrived after shutdown(); dropped")}

  def handle_call({:ingest, event}, _, s) do
    s = enqueue(s, event)
    {:reply, :ok, if(s.stats.pending >= s.batch, do: start(s), else: s)}
  end

  def handle_call(:flush, from, s), do: {:noreply, start(%{s | waiters: [from | s.waiters]})}

  def handle_call({:shutdown, ms}, from, s) do
    if s.timer, do: Process.cancel_timer(s.timer)
    s = %{s | closed: true, timer: nil, waiters: [from | s.waiters]}

    cond do
      ms <= 0 ->
        {:noreply, expire(s)}

      s.deadline ->
        {:noreply, s}

      true ->
        {:noreply,
         start(%{s | deadline: Process.send_after(self(), :deadline, min(ms, 2_147_483_647))})}
    end
  end

  defp drop(s, k, msg), do: update_in(s.stats.dropped, &(&1 + 1)) |> warn(k, msg, %{})

  defp warn(s, k, msg, extra) do
    now = System.monotonic_time(:millisecond)

    if s.warnings[k] && now - s.warnings[k] < 60000 do
      s
    else
      try do
        if s.warn,
          do: s.warn.("Axiom ingest: " <> msg, Map.put(extra, :dataset, s.dataset)),
          else: IO.warn("Axiom ingest: " <> msg)
      rescue
        _ -> :ok
      end

      put_in(s.warnings[k], now)
    end
  end

  defp enqueue(s, event) do
    doc =
      Map.merge(s.stamp, event)
      |> Map.put_new("_time", DateTime.to_iso8601(DateTime.utc_now(:millisecond)))

    doc = if s.before, do: s.before.(doc), else: doc
    line = safe_stringify(doc)

    cond do
      !doc ->
        s

      s.stats.pending >= s.max_events ->
        drop(s, :full, "queue full (#{s.max_events} events); dropping events")

      !line ->
        drop(s, :bad, "dropped an event that could not be serialized")

      byte_size(line) + 1 > s.batch_bytes ->
        drop(s, :large, "dropped an event larger than #{s.batch_bytes} bytes")

      byte_size(line) + 1 + s.bytes > s.max_bytes ->
        drop(s, :bytes, "queue full (#{s.max_bytes} bytes); dropping events")

      true ->
        timer = s.timer || Process.send_after(self(), :tick, s.interval)
        stats = %{s.stats | queued: s.stats.queued + 1, pending: s.stats.pending + 1}

        %{
          s
          | stats: stats,
            timer: timer,
            q: :queue.in(line, s.q),
            bytes: s.bytes + byte_size(line) + 1
        }
    end
  rescue
    _ -> drop(s, :ingest, "could not queue an event")
  end

  defp take(q, 0, _, lines, used), do: {q, lines, used}

  defp take(q, n, limit, lines, used) do
    case :queue.out(q) do
      {{:value, line}, rest} when used + byte_size(line) + 1 <= limit ->
        take(rest, n - 1, limit, [line | lines], used + byte_size(line) + 1)

      _ ->
        {q, lines, used}
    end
  end

  defp finish(s) do
    if s.deadline, do: Process.cancel_timer(s.deadline)
    Enum.each(s.waiters, &GenServer.reply(&1, :ok))
    %{s | waiters: [], deadline: nil}
  end

  defp start(%{active: a} = s) when a != nil, do: s
  defp start(%{stats: %{pending: 0}} = s), do: finish(s)

  defp start(s) do
    {q, lines, used} = take(s.q, s.batch, s.batch_bytes, [], 0)
    count = length(lines)
    args = Keyword.put(s.args, :body, Enum.join(Enum.reverse(lines), "\n"))
    retries = if s.closed, do: 0, else: s.retries
    base = s.base

    task =
      Task.Supervisor.async_nolink(Molecule.Analytics.Tasks, fn ->
        post(args, retries, base, 0)
      end)

    %{
      s
      | q: q,
        bytes: s.bytes - used,
        stats: %{s.stats | pending: s.stats.pending - count},
        active: {task, count}
    }
  end

  defp post(args, retries, base, attempt) do
    case Req.request(args) do
      {:ok, %{status: status, body: body}} when status in 200..299 ->
        case Jason.decode(body) do
          {:ok, %{"failed" => n}} -> {:ok, failed(n)}
          _ -> {:ok, 0}
        end

      {:ok, %{status: status}} when status < 500 and status != 429 ->
        {:error, status}

      result when attempt < retries ->
        delay =
          case result do
            {:ok, %{status: status} = resp} when status in [429, 503] ->
              retry_after_ms(List.first(Req.Response.get_header(resp, "retry-after")))

            _ ->
              nil
          end

        Process.sleep(
          if(delay,
            do: max(base, delay),
            else: min(2_147_483_647, base * Integer.pow(2, attempt))
          )
        )

        post(args, retries, base, attempt + 1)

      _ ->
        {:error, :retries}
    end
  end

  defp failed(n) when is_number(n), do: max(0, floor(n))

  defp failed(s) when is_binary(s) do
    case Float.parse(s) do
      {n, ""} -> failed(n)
      _ -> 0
    end
  end

  defp failed(_), do: 0

  defp expire(s) do
    pending =
      s.stats.pending +
        case s.active do
          nil ->
            0

          {task, n} ->
            Task.shutdown(task, :brutal_kill)
            n
        end

    finish(%{
      s
      | active: nil,
        q: :queue.new(),
        bytes: 0,
        stats: %{s.stats | pending: 0, dropped: s.stats.dropped + pending}
    })
  end

  @impl true
  def handle_info(:tick, %{closed: false} = s),
    do: {:noreply, start(%{s | timer: Process.send_after(self(), :tick, s.interval)})}

  def handle_info(:deadline, s), do: {:noreply, expire(s)}

  def handle_info({:DOWN, ref, _, _, _}, %{active: {%{ref: ref}, _}} = s),
    do: handle_info({ref, {:error, :retries}}, s)

  def handle_info({ref, result}, %{active: {%{ref: ref}, count}} = s) do
    Process.demonitor(ref, [:flush])

    dropped =
      case result do
        {:ok, n} -> min(count, n)
        _ -> count
      end

    s = %{
      s
      | active: nil,
        stats: %{
          s.stats
          | sent: s.stats.sent + count - dropped,
            dropped: s.stats.dropped + dropped
        }
    }

    s =
      case result do
        {:ok, 0} ->
          s

        {:ok, _} ->
          warn(s, :partial, "Axiom stored #{count - dropped} of #{count} events", %{
            failed: dropped
          })

        {:error, :retries} ->
          warn(s, :retries, "dropped a batch after retries", %{events: count})

        {:error, status} ->
          warn(s, status, "Axiom refused a batch (#{status})", %{events: count, status: status})
      end

    {:noreply, if(s.closed or elem(result, 0) == :ok, do: start(s), else: finish(s))}
  end

  def handle_info(_, s), do: {:noreply, s}
end

defmodule Molecule.Analytics.Axiom do
  @behaviour Molecule.Analytics
  alias Molecule.Axiom
  def name, do: "axiom"

  def register_lifecycle(pid),
    do:
      Molecule.Lifecycle.register(:shutdown, %{
        name: "axiom",
        timeout_ms: 6000,
        run: fn -> shutdown(pid) end
      })

  def child_spec(opts), do: %{id: __MODULE__, start: {Axiom, :start_link, [opts]}}
  defdelegate start_link(opts), to: Axiom
  defdelegate stats(pid), to: Axiom
  defdelegate enabled?(pid), to: Axiom
  defdelegate dataset(pid), to: Axiom
  defdelegate shutdown(pid), to: Axiom
  defdelegate shutdown(pid, deadline), to: Axiom
  @impl true
  defdelegate flush(pid), to: Axiom
  defp keys(m), do: Map.new(m || %{}, fn {k, v} -> {to_string(k), v} end)

  defp emit(pid, kind, event, user, fields) do
    doc =
      Axiom.defined(
        Map.merge(%{"kind" => kind, "event" => event, "userId" => user["userId"]}, fields)
      )

    Axiom.ingest(pid, doc)
  end

  @impl true
  def identify(pid, user) do
    u = keys(user)

    properties =
      keys(u["traits"])
      |> Map.merge(%{"email" => u["email"], "name" => u["name"]})
      |> Axiom.defined()

    emit(pid, "identify", "user.identified", u, %{"properties" => properties})
  end

  @impl true
  def track(pid, event) do
    e = keys(event)

    emit(pid, "track", e["name"], e, %{
      "anonymousId" => e["anonymousId"],
      "properties" => e["properties"],
      "_time" => e["timestamp"]
    })
  end

  @impl true
  def page(pid, view) do
    v = keys(view)

    props =
      Enum.reduce(
        ~w(name category url path referrer),
        keys(v["properties"]),
        &Map.put(&2, &1, v[&1])
      )
      |> Axiom.defined()

    emit(pid, "page", "page.view", v, %{"anonymousId" => v["anonymousId"], "properties" => props})
  end

  @impl true
  def group(pid, id, traits),
    do: emit(pid, "group", "group", %{}, %{"groupId" => id, "properties" => traits})
end

defmodule Molecule.Logger.Axiom do
  alias Molecule.Axiom
  @levels ~w(trace debug info warn error)a
  def split_log_args(args) do
    {words, fields, errors, extra} =
      Enum.reduce(args, {[], %{}, [], []}, fn arg, {w, f, e, x} ->
        cond do
          is_binary(arg) or is_number(arg) or is_boolean(arg) -> {[to_string(arg) | w], f, e, x}
          is_exception(arg) -> {w, f, [arg | e], x}
          is_map(arg) and !is_struct(arg) -> {w, Map.merge(f, arg), e, x}
          true -> {w, f, e, [arg | x]}
        end
      end)

    fields =
      case errors do
        [] -> fields
        [e] -> Map.put(fields, "error", e)
        _ -> Map.put(fields, "errors", Enum.reverse(errors))
      end

    fields = if extra == [], do: fields, else: Map.put(fields, "args", Enum.reverse(extra))

    message =
      if words == [] and is_exception(fields["error"]),
        do: Exception.message(fields["error"]),
        else: Enum.reverse(words) |> Enum.join(" ")

    %{message: message, fields: fields}
  end

  def sink(pid, opts \\ []) do
    callbacks = logger(pid, opts)
    fn level, args -> Map.fetch!(callbacks, level).(args) end
  end

  def logger(pid, opts \\ []) do
    inner = Keyword.get(opts, :inner, :console)

    threshold =
      Enum.find_index(@levels, &(to_string(&1) == to_string(opts[:level] || :info))) || 2

    callbacks =
      for {level, n} <- Enum.with_index(@levels), into: %{} do
        {level,
         fn args ->
           args = List.wrap(args)

           case inner do
             nil -> :ok
             :console -> Molecule.Bond.console(level, args, 0)
             sink -> sink[level].(args)
           end

           if n >= threshold and Axiom.enabled?(pid) do
             %{message: message, fields: fields} = split_log_args(args)
             event = %{"kind" => "log", "level" => to_string(level), "message" => message}

             fields =
               if opts[:fields_mode] in [:object, "object"],
                 do: fields,
                 else: Axiom.safe_stringify(fields) || "{}"

             Axiom.ingest(
               pid,
               if(fields in [%{}, "{}"], do: event, else: Map.put(event, "fields", fields))
             )
           end

           :ok
         end}
      end

    Map.merge(callbacks, %{
      enabled: Axiom.enabled?(pid),
      flush: fn -> Axiom.flush(pid) end,
      shutdown: fn -> Axiom.shutdown(pid) end
    })
  end
end
