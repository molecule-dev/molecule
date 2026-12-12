defmodule Molecule.RateLimit do
  @moduledoc "Fixed-window and sliding-window provider dispatch, with a Plug middleware."
  @behaviour Plug
  import Plug.Conn
  alias Molecule.Bond
  @callback run(GenServer.server(), tuple()) :: map() | :ok | non_neg_integer()
  def expect, do: Bond.expect("rate-limit")
  def set_provider(provider), do: Bond.bond("rate-limit", provider)
  def has_provider?, do: Bond.bonded?("rate-limit")

  def provider!,
    do:
      Bond.get("rate-limit") ||
        raise(
          ArgumentError,
          "Rate-limit provider not configured. Bond one first using bond('rate-limit', provider)."
        )

  defp dispatch({mod, pid}, op), do: mod.run(pid, op)
  def check(key), do: dispatch(provider!(), {:check, key, 1, []})

  def consume(key, cost \\ 1, options \\ []),
    do: dispatch(provider!(), {:consume, key, cost, options})

  def reset(key), do: dispatch(provider!(), {:reset, key, 0, []})
  def get_remaining(key), do: dispatch(provider!(), {:remaining, key, 0, []})
  def refund(key, cost \\ 1), do: dispatch(provider!(), {:refund, key, cost, []})
  def configure(opts), do: dispatch(provider!(), {:configure, opts})
  @impl Plug
  def init(opts), do: opts
  @impl Plug
  def call(conn, opts) do
    provider = provider!()
    ip = if conn.remote_ip, do: to_string(:inet.ntoa(conn.remote_ip)), else: "unknown"
    key = (opts[:key_prefix] || "") <> (opts[:key] || ip)
    result = dispatch(provider, {:consume, key, 1, Keyword.take(opts, [:window_ms, :max])})

    conn =
      conn
      |> put_resp_header("ratelimit-limit", to_string(result.total))
      |> put_resp_header("ratelimit-remaining", to_string(result.remaining))
      |> put_resp_header(
        "ratelimit-reset",
        to_string(ceil(DateTime.to_unix(result.resetAt, :millisecond) / 1000))
      )

    cond do
      !result.allowed ->
        conn
        |> put_resp_header("retry-after", to_string(result[:retryAfter] || 1))
        |> put_resp_content_type("application/json")
        |> send_resp(429, Jason.encode!(%{error: "Too many requests. Please try again later."}))
        |> halt()

      opts[:skip_failed_requests] || opts[:skip_successful_requests] ->
        register_before_send(conn, fn c ->
          if (c.status >= 400 && opts[:skip_failed_requests]) ||
               (c.status < 400 && opts[:skip_successful_requests]) do
            try do
              dispatch(provider, {:refund, key, 1, []})
            rescue
              _ ->
                Bond.get_logger().warn.(
                  "[api-rate-limit] failed to refund a skipped request; its token stays counted"
                )
            end
          end

          c
        end)

      true ->
        conn
    end
  end
end

defmodule Molecule.RateLimit.Server do
  use GenServer
  @safe 9_007_199_254_740_991
  @default [window_ms: 60000, max: 100, key_prefix: ""]
  @consume """
  redis.call('ZREMRANGEBYSCORE',KEYS[1],0,ARGV[1])
  local n=redis.call('ZCARD',KEYS[1])
  local amount=tonumber(ARGV[2])
  if n+amount>tonumber(ARGV[3]) then return {0,n} end
  for i=1,amount do redis.call('ZADD',KEYS[1],ARGV[4],ARGV[6]..':'..i) end
  redis.call('PEXPIRE',KEYS[1],ARGV[5])
  return {1,n+amount}
  """
  def start_link(opts, backend),
    do: GenServer.start_link(__MODULE__, {opts, backend}, Keyword.take(opts, [:name]))

  def run(pid, op) do
    case GenServer.call(pid, op, 6500) do
      {:raise, e} -> raise e
      result -> result
    end
  end

  @impl true
  def init({opts, backend}) do
    redis =
      if backend == :redis do
        options =
          case opts[:url] || System.get_env("REDIS_URL") do
            nil ->
              [
                host: opts[:host] || System.get_env("REDIS_HOST", "localhost"),
                port: opts[:port] || String.to_integer(System.get_env("REDIS_PORT", "6379")),
                password: opts[:password] || System.get_env("REDIS_PASSWORD"),
                database: opts[:db] || 0
              ]
              |> Enum.reject(fn {_, v} -> is_nil(v) end)

            url ->
              url
          end

        {:ok, pid} = Redix.start_link(options)
        pid
      end

    {:ok,
     %{
       config: @default,
       buckets: %{},
       redis: redis,
       prefix: if(redis, do: opts[:key_prefix] || "rl:", else: ""),
       open: (opts[:fail_mode] || System.get_env("REDIS_RATE_LIMIT_FAIL_MODE")) == "open"
     }}
  end

  defp limits(config, opts) do
    c = Keyword.merge(config, opts)

    unless c[:window_ms] in 1..@safe and c[:max] in 0..@safe,
      do:
        raise(
          ArgumentError,
          "Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer"
        )

    c
  end

  @impl true
  def handle_call(op, _, s) do
    {reply, next} = apply_op(op, s)
    {:reply, reply, next}
  rescue
    e -> {:reply, {:raise, e}, s}
  end

  defp apply_op({:configure, opts}, s), do: {:ok, %{s | config: limits(s.config, opts)}}
  defp apply_op({:refund, _, cost, _}, s) when cost <= 0, do: {:ok, s}

  defp apply_op({op, key, cost, opts}, s) do
    if op == :refund and cost not in 1..@safe,
      do: raise(ArgumentError, "Refund cost must be a safe integer")

    if op == :consume and cost not in 1..@safe,
      do: raise(ArgumentError, "Rate limit cost must be a positive safe integer")

    c = limits(s.config, opts)

    if s.redis && op == :consume && cost > 1000 && cost <= c[:max],
      do: raise(ArgumentError, "A Redis rate limit operation can consume at most 1000 tokens")

    name =
      s.prefix <>
        if(s.config[:key_prefix] in ["", nil], do: key, else: s.config[:key_prefix] <> ":" <> key)

    now = System.system_time(:millisecond)
    if s.redis, do: redis(s, op, name, cost, c, now), else: memory(s, op, name, cost, opts, now)
  end

  defp result(:remaining, _, count, c, _, _), do: max(0, c[:max] - count)

  defp result(_, allowed, count, c, start, now) do
    reset = start + c[:window_ms]

    row = %{
      allowed: allowed,
      total: c[:max],
      remaining: max(0, c[:max] - count),
      resetAt: DateTime.from_unix!(reset, :millisecond)
    }

    if allowed, do: row, else: Map.put(row, :retryAfter, max(1, ceil((reset - now) / 1000)))
  end

  defp memory(s, :reset, key, _, _, _), do: {:ok, %{s | buckets: Map.delete(s.buckets, key)}}

  defp memory(s, :refund, key, cost, _, now) do
    case s.buckets[key] do
      {start, n, config} when n > 0 ->
        cond do
          now - start >= config[:window_ms] -> {:ok, s}
          n <= cost -> memory(s, :reset, key, 0, [], now)
          true -> {:ok, put_in(s, [:buckets, key], {start, n - cost, config})}
        end

      _ ->
        {:ok, s}
    end
  end

  defp memory(s, op, key, cost, opts, now) do
    {start, n, config, s} =
      case s.buckets[key] do
        {start, n, config} ->
          if now - start < config[:window_ms] do
            {start, n, limits(config, opts), s}
          else
            {now, 0, limits(s.config, opts), %{s | buckets: Map.delete(s.buckets, key)}}
          end

        nil ->
          new_bucket(s, limits(s.config, opts), now)
      end

    allowed = n + cost <= config[:max]

    if op == :consume and allowed do
      next = put_in(s, [:buckets, key], {start, n + cost, config})
      {result(op, true, n + cost, config, start, now), next}
    else
      {result(op, allowed, n, config, start, now), s}
    end
  end

  defp new_bucket(s, c, now) when map_size(s.buckets) < 10000, do: {now, 0, c, s}

  defp new_bucket(s, c, now) do
    {key, {start, _, old}} =
      Enum.min_by(s.buckets, fn {_, {t, _, config}} -> t + config[:window_ms] end)

    if now - start >= old[:window_ms] do
      {now, 0, c, %{s | buckets: Map.delete(s.buckets, key)}}
    else
      {start, c[:max], Keyword.put(c, :window_ms, old[:window_ms]), s}
    end
  end

  defp redis(s, op, key, cost, c, now) do
    window = c[:window_ms]

    case op do
      :reset ->
        Redix.command!(s.redis, ["DEL", key])
        {:ok, s}

      :refund ->
        Redix.command!(s.redis, ["ZREMRANGEBYRANK", key, -cost, -1])
        {:ok, s}

      :consume ->
        [allowed, n] =
          Redix.command!(s.redis, [
            "EVAL",
            @consume,
            1,
            key,
            now - window,
            cost,
            c[:max],
            now,
            window,
            Ecto.UUID.generate()
          ])

        {result(op, allowed == 1, n, c, now, now), s}

      _ ->
        [_, n] =
          Redix.pipeline!(s.redis, [["ZREMRANGEBYSCORE", key, 0, now - window], ["ZCARD", key]])

        unless is_integer(n), do: raise("Redis pipeline failed")
        {result(op, n < c[:max], n, c, now, now), s}
    end
  rescue
    e ->
      operation = if op == :remaining, do: "getRemaining", else: to_string(op)

      Molecule.Analytics.track_bond_failure(%{
        bond: "rate-limit-redis",
        operation: operation,
        error: %{name: "RedisError"}
      })

      count = if s.open, do: 0, else: c[:max]

      case op do
        :reset -> reraise e, __STACKTRACE__
        :refund -> {:ok, s}
        _ -> {result(op, cost <= c[:max] - count, count, c, now, now), s}
      end
  end
end

for {mod, backend} <- [{Molecule.RateLimit.Memory, :memory}, {Molecule.RateLimit.Redis, :redis}] do
  defmodule mod do
    @behaviour Molecule.RateLimit
    @backend backend
    def child_spec(opts), do: %{id: __MODULE__, start: {__MODULE__, :start_link, [opts]}}
    def start_link(opts), do: Molecule.RateLimit.Server.start_link(opts, @backend)
    @impl true
    defdelegate run(pid, op), to: Molecule.RateLimit.Server
  end
end
