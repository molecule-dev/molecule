defmodule Molecule.Permissions.Custom do
  @moduledoc "Supervised, in-memory scoped role and permission store."
  use Agent
  @behaviour Molecule.Permissions
  def start_link(opts),
    do:
      Agent.start_link(
        fn ->
          %{roles: [], grants: %{}, counter: 0, wildcards: Keyword.get(opts, :wildcards, true)}
        end,
        Keyword.take(opts, [:name])
      )

  defp lookup(s, name), do: Enum.find(s.roles, &(&1["name"] == name))
  defp perms(s, name), do: lookup(s, name)["permissions"] || []
  defp matches?(pattern, value, wildcards), do: pattern == value or (wildcards and pattern == "*")

  defp allowed?(conditions, context) do
    Enum.all?(conditions || %{}, fn {key, v} ->
      is_map(context) and Map.has_key?(context, key) and not is_map(v) and not is_list(v) and
        context[key] == v
    end)
  end

  @impl true
  def can(server, subject, action, resource, context) do
    Agent.get(server, fn s ->
      Enum.any?(s.grants[subject] || [], fn {role, scope} ->
        (is_nil(scope) or context["scope"] == scope) and
          Enum.any?(perms(s, role), fn p ->
            matches?(p["action"], action, s.wildcards) and
              matches?(p["resource"], resource, s.wildcards) and
              allowed?(p["conditions"], context)
          end)
      end)
    end)
  end

  @impl true
  def assign(server, subject, role, scope) do
    Agent.update(server, fn s ->
      grants = Map.update(s.grants, subject, [{role, scope}], &Enum.uniq(&1 ++ [{role, scope}]))
      %{s | grants: grants}
    end)
  end

  @impl true
  def revoke(server, subject, role, scope) do
    Agent.update(server, fn s ->
      grants =
        case List.delete(s.grants[subject] || [], {role, scope}) do
          [] -> Map.delete(s.grants, subject)
          rest -> Map.put(s.grants, subject, rest)
        end

      %{s | grants: grants}
    end)
  end

  @impl true
  def get_roles(server, subject) do
    Agent.get(server, fn s ->
      for {name, scope} <- s.grants[subject] || [] do
        record = lookup(s, name) || %{"id" => name, "name" => name, "permissions" => []}
        if is_nil(scope), do: record, else: Map.put(record, "scope", scope)
      end
    end)
  end

  defp permission(%{"id" => id} = p) when id not in [nil, ""], do: p

  defp permission(p) do
    suffix =
      (:rand.uniform(2_176_782_336) - 1)
      |> Integer.to_string(36)
      |> String.downcase()
      |> String.pad_leading(6, "0")

    Map.put(p, "id", "perm-#{System.system_time(:millisecond)}-#{suffix}")
  end

  @impl true
  def create_role(server, role) do
    permissions = Enum.map(role["permissions"], &permission/1)

    Agent.get_and_update(server, fn s ->
      id = s.counter + 1

      record =
        Map.take(role, ~w(name description))
        |> Map.merge(%{"id" => "role-#{id}", "permissions" => permissions})

      {record, %{s | counter: id, roles: s.roles ++ [record]}}
    end)
  end

  @impl true
  def delete_role(server, id) do
    Agent.update(server, fn s ->
      case Enum.find(s.roles, &(&1["id"] == id)) do
        nil ->
          s

        record ->
          grants =
            for {subject, entries} <- s.grants,
                filtered = Enum.reject(entries, fn {name, _} -> name == record["name"] end),
                filtered != [],
                into: %{},
                do: {subject, filtered}

          %{s | roles: List.delete(s.roles, record), grants: grants}
      end
    end)
  end

  @impl true
  def get_permissions(server, role), do: Agent.get(server, &perms(&1, role))

  defp modify(server, role, f) do
    Agent.update(server, fn s ->
      case Enum.find_index(s.roles, &(&1["name"] == role)) do
        nil -> s
        i -> %{s | roles: List.update_at(s.roles, i, &Map.update!(&1, "permissions", f))}
      end
    end)
  end

  @impl true
  def add_permission(server, role, p), do: modify(server, role, &(&1 ++ [permission(p)]))
  @impl true
  def remove_permission(server, role, id),
    do: modify(server, role, fn ps -> Enum.reject(ps, &(&1["id"] == id)) end)
end
