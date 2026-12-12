defmodule Molecule.UpstreamBalancer do
  use Molecule.Provider, "upstream-balancer"
end

defmodule Molecule.UpstreamBalancer.Default do
  use Agent
  @behaviour Molecule.UpstreamBalancer
  @initial %{cursor: %{}, failed: %{}, draining: MapSet.new()}
  def name, do: "default"
  def default_cooldown_ms, do: 10000

  def start_link(opts) do
    cooldown = max(0, floor(opts[:failure_cooldown_ms] || default_cooldown_ms()))
    now = opts[:now] || fn -> System.monotonic_time(:millisecond) end

    Agent.start_link(
      fn -> Map.merge(@initial, %{now: now, cooldown: cooldown}) end,
      Keyword.take(opts, [:name])
    )
  end

  def upstream_key(%{host: h, port: p}), do: "#{h}:#{p}"
  def upstream_key(%{"host" => h, "port" => p}), do: "#{h}:#{p}"

  defp suspect(s, m) do
    case s.failed[upstream_key(m)] do
      nil -> false
      at -> s.now.() - at < s.cooldown
    end
  end

  defp draining(s, m),
    do:
      m[:draining] == true or m["draining"] == true or MapSet.member?(s.draining, upstream_key(m))

  @impl true
  def is_suspect(pid, m), do: Agent.get(pid, &suspect(&1, m))
  @impl true
  def is_draining(pid, m), do: Agent.get(pid, &draining(&1, m))
  @impl true
  def note_failure(pid, m),
    do: Agent.update(pid, fn s -> put_in(s, [:failed, upstream_key(m)], s.now.()) end)

  @impl true
  def note_success(pid, m),
    do: Agent.update(pid, fn s -> %{s | failed: Map.delete(s.failed, upstream_key(m))} end)

  @impl true
  def mark_draining(pid, k),
    do: Agent.update(pid, fn s -> %{s | draining: MapSet.put(s.draining, k)} end)

  @impl true
  def clear_draining(pid, k),
    do: Agent.update(pid, fn s -> %{s | draining: MapSet.delete(s.draining, k)} end)

  @impl true
  def reset(pid), do: Agent.update(pid, &Map.merge(&1, @initial))
  @impl true
  def pick(_, _, []), do: raise(ArgumentError, "pickUpstream: the upstream set is empty")
  def pick(pid, host, members), do: choose(pid, host, members, nil)
  @impl true
  def pick_retry(_, _, _, []),
    do: raise(ArgumentError, "pickRetryUpstream: the upstream set is empty")

  def pick_retry(pid, host, avoid, members), do: choose(pid, host, members, upstream_key(avoid))
  defp choose(_, _, [member], _), do: member

  defp choose(pid, host, members, avoid) do
    Agent.get_and_update(pid, fn s ->
      size = length(members)
      cursor = Map.get(s.cursor, host, 0)
      start = if avoid, do: cursor, else: rem(cursor, size)
      {left, right} = Enum.split(Enum.with_index(members), start)
      rows = Enum.reject(right ++ left, fn {m, _} -> upstream_key(m) == avoid end)

      case rows do
        [] ->
          {hd(members), s}

        [first | _] ->
          {chosen, i} =
            Enum.find(rows, first, fn {m, _} -> !suspect(s, m) and !draining(s, m) end)

          {chosen, put_in(s, [:cursor, host], rem(i + 1, size))}
      end
    end)
  end
end
