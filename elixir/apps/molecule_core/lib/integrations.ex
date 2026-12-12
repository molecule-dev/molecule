defmodule Molecule.Activity do
  @moduledoc "Best-effort activity events. A sink failure never undoes the original operation."
  alias Molecule.Bond
  @callback record(term(), map()) :: term()
  def set_sink(provider), do: Bond.bond("activity-sink", provider)
  def get_sink, do: Bond.get("activity-sink")
  def has_sink?, do: Bond.bonded?("activity-sink")

  def record(event) do
    if sink = get_sink() do
      {module, opts} = sink
      module.record(opts, event)
    end

    :ok
  rescue
    error ->
      Bond.get_logger().warn.([
        "Activity sink failed to record event; continuing (best-effort)",
        %{
          eventId: event[:id] || event["id"],
          eventType: event[:type] || event["type"],
          error: error
        }
      ])

      :ok
  end
end

defmodule Molecule.ExternalAuth do
  @moduledoc "Verify identity tokens with the selected identity service."
  alias Molecule.Bond
  @callback verify_user_token(term(), String.t()) :: map() | nil
  def expect, do: Bond.expect("external-auth")
  def set_provider(provider), do: Bond.bond("external-auth", provider)
  def get_provider, do: Bond.fetch!("external-auth")
  def has_provider?, do: Bond.bonded?("external-auth")

  def verify_user_token(token) do
    unless has_provider?(),
      do:
        raise(
          ArgumentError,
          "No external-auth provider bonded — setProvider(provider) from a bond like @molecule/api-external-auth-supabase at startup."
        )

    {module, opts} = get_provider()
    module.verify_user_token(opts, token)
  end
end

defmodule Molecule.DeployTarget do
  @moduledoc "Named deployment targets without an implicit default."
  alias Molecule.Bond
  @callback deploy(term(), map()) :: map()
  @callback remove(term(), String.t(), map() | nil) :: term()
  def category, do: "deploy-target"
  def set_provider(name, provider), do: Bond.bond(category(), name, provider)
  def get_provider(name), do: Bond.get(category(), name)
  def has_provider?(name), do: Bond.bonded?(category(), name)
  def list_providers, do: Bond.get_all(category())

  def provider!(name),
    do:
      get_provider(name) ||
        raise(
          ArgumentError,
          "No deploy target is bonded as '#{name}'. Bond one with setProvider('#{name}', provider)."
        )
end

defmodule Molecule.GitProvider do
  @moduledoc "Git service descriptors keyed by provider ID."
  alias Molecule.Bond
  @callback api_base_for_host(String.t()) :: String.t()
  @callback api_headers(String.t() | nil) :: map()
  @callback list_repositories(map()) :: [map()]
  @callback get_repository(map()) :: map() | nil
  @category "git-provider"
  def register(%{id: id} = provider), do: Bond.bond(@category, id, provider)
  def get(id), do: Bond.get(@category, id)
  def has?(id), do: Bond.bonded?(@category, id)
  def list, do: Bond.get_all(@category) |> Map.values() |> Enum.sort_by(&String.downcase(&1.id))
  def clear, do: Bond.unbond_all(@category)

  def require_provider(id) do
    get(id) || missing(id)
  end

  defp missing(id) do
    detail =
      case Bond.get_all(@category) |> Map.keys() |> Enum.sort() do
        [] -> "None are wired — call registerGitProvider() in setupBonds()."
        names -> "Wired: " <> Enum.join(names, ", ") <> "."
      end

    raise ArgumentError, ~s(No git provider is wired for "#{id}". ) <> detail
  end
end
