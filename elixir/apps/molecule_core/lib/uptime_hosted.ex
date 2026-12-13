defmodule Molecule.Uptime.Hosted do
  @moduledoc "Hosted probes and project monitor scheduling."
  @behaviour Molecule.Uptime
  alias Molecule.Hosted
  def name, do: "molecule"
  def limits, do: %{minIntervalSeconds: 60, maxIntervalSeconds: 86400, maxHistoryLimit: 500}

  defp post(opts, path, data),
    do:
      Hosted.post(
        Keyword.put_new(opts, :timeout_ms, 45000),
        "uptime/" <> path,
        data,
        Hosted.hints("uptime")
      )

  defp validate(input) do
    case Molecule.Uptime.validate(input) do
      %{"ok" => true, "spec" => spec} -> spec
      %{"message" => message} -> Hosted.invalid(message)
    end
  end

  @impl true
  def probe(opts, input) do
    case post(opts, "probe", validate(input)) do
      %{"status" => s, "checkedAt" => t} = r when is_binary(s) and is_binary(t) -> r
      _ -> Hosted.upstream("molecule.dev returned no probe verdict.")
    end
  end

  def schedule_monitor(opts, input) do
    unless input["intervalSeconds"] in 60..86400,
      do: Hosted.invalid(~s("intervalSeconds" must be a whole number between 60 and 86400.))

    body = Map.merge(validate(input), Map.take(input, ~w(intervalSeconds id alertPush paused)))

    case post(opts, "schedule", body) do
      %{"monitor" => %{"id" => id} = m} when id not in [nil, ""] -> m
      _ -> Hosted.upstream("molecule.dev returned no monitor.")
    end
  end

  def list_monitors(opts), do: post(opts, "monitors", %{})["monitors"] || []

  def monitor_history(opts, id, limit \\ 100) do
    if id in [nil, ""], do: Hosted.invalid(~s("monitorId" is required.))

    unless limit in 1..500,
      do: Hosted.invalid(~s("limit" must be a whole number between 1 and 500.))

    post(opts, "history", %{"monitorId" => id, "limit" => limit})
  end

  def remove_monitor(opts, id) do
    if id in [nil, ""], do: Hosted.invalid(~s("id" is required.))
    post(opts, "remove", %{"id" => id})
  end
end
