defmodule Molecule.Database.DeviceMigration do
  use Ecto.Migration

  def change do
    alter table(:molecule_devices) do
      add(:name, :text)
      add(:created_at, :string)
      add(:updated_at, :string)
      add(:push_platform, :string)
      add(:push_subscription, :map)
      add(:has_push_subscription, :boolean)
    end

    create(index(:molecule_devices, [:user_id, :updated_at]))
    create(index(:molecule_devices, [:user_id, :created_at]))
  end
end

defmodule Molecule.Devices do
  @moduledoc "Device inventory, push registrations and revocation of active account sessions."
  use Agent
  import Ecto.Query
  alias Molecule.Accounts.Device
  alias Molecule.Database
  def start_link(_), do: Agent.start_link(fn -> [] end, name: __MODULE__)

  def on_revoked(fun) do
    Agent.update(__MODULE__, &Enum.uniq(&1 ++ [fun]))
    fn -> Agent.update(__MODULE__, &List.delete(&1, fun)) end
  end

  def notify_after_commit({:ok, _} = result) do
    revoked(nil)
    result
  end

  def notify_after_commit(error), do: error

  def watch(id) do
    Registry.register(__MODULE__.Sockets, id, id)
    Registry.register(__MODULE__.Sockets, nil, id)
    unless exists?(id), do: send(self(), :close)
  end

  def revoked(id) do
    Registry.dispatch(__MODULE__.Sockets, id, fn sockets ->
      for {pid, device} <- sockets, do: send(pid, {:recheck_device, device})
    end)

    for listener <- Agent.get(__MODULE__, & &1) do
      try do
        listener.(id)
      catch
        _, _ -> :ok
      end
    end

    :ok
  end

  defp track(event) do
    if Molecule.Analytics.has_provider?(), do: Molecule.Analytics.track(event)
  catch
    _, _ -> :ok
  end

  defp now, do: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()

  def register(uid, name) do
    time = now()
    id = Ecto.UUID.generate()

    Database.repo().insert!(%Device{
      id: id,
      user_id: uid,
      name: name,
      created_at: time,
      updated_at: time
    })

    track(%{name: "device.registered", userId: uid, properties: %{deviceId: id}})
    id
  end

  def create_or_update(uid, name) do
    case Database.repo().one(
           from(d in Device, where: d.user_id == ^uid and d.name == ^name, limit: 1)
         ) do
      nil ->
        register(uid, name)

      d ->
        update_last_seen(d.id)
        d.id
    end
  rescue
    _ -> nil
  end

  def update_last_seen(id) do
    Database.repo().update_all(from(d in Device, where: d.id == ^id), set: [updated_at: now()])
    :ok
  rescue
    _ -> :ok
  end

  def exists?(id), do: Database.repo().exists?(from(d in Device, where: d.id == ^id))

  defp remove(q, id) do
    Database.repo().delete_all(q)
    revoked(id)
  rescue
    _ -> :ok
  end

  def delete(id), do: remove(from(d in Device, where: d.id == ^id), id)
  def delete_by_user_id(uid), do: remove(from(d in Device, where: d.user_id == ^uid), nil)

  def delete_others_by_user_id(uid, keep),
    do: remove(from(d in Device, where: d.user_id == ^uid and d.id != ^keep), nil)

  def get_with_push_subscription(uid) do
    Database.repo().all(
      from(d in Device, where: d.user_id == ^uid and d.has_push_subscription == true)
    )
    |> Enum.map(&public/1)
  rescue
    _ -> []
  end

  @fields %{
    "name" => :name,
    "pushSubscription" => :push_subscription,
    "hasPushSubscription" => :has_push_subscription,
    "pushPlatform" => :push_platform
  }
  def public(d),
    do: %{
      "id" => d.id,
      "userId" => d.user_id,
      "name" => d.name,
      "pushPlatform" => d.push_platform,
      "pushSubscription" => d.push_subscription,
      "hasPushSubscription" => d.has_push_subscription,
      "createdAt" => d.created_at,
      "updatedAt" => d.updated_at
    }

  def find(uid, id), do: Database.repo().get_by(Device, user_id: uid, id: id)

  def query(uid, did, params) do
    limit =
      case params["limit"] do
        s when is_binary(s) ->
          case Molecule.Config.number(s) do
            n when is_number(n) and n != 0 -> min(500, max(1, trunc(n)))
            :infinity -> 500
            _ -> 100
          end

        _ ->
          100
      end

    by = if params["orderBy"] == "createdAt", do: :created_at, else: :updated_at
    dir = if params["orderDirection"] == "asc", do: :asc, else: :desc
    q = from(d in Device, where: d.user_id == ^uid, order_by: ^[{dir, by}], limit: ^limit)

    q =
      for side <- ~w(before after),
          is_map(params[side]),
          {key, col} <- [{"createdAt", :created_at}, {"updatedAt", :updated_at}],
          v = params[side][key],
          is_binary(v) and v != "",
          reduce: q do
        q ->
          if side == "before",
            do: where(q, [d], field(d, ^col) < ^v),
            else: where(q, [d], field(d, ^col) > ^v)
      end

    {current, rest} = Database.repo().all(q) |> Enum.split_with(&(&1.id == did))
    Enum.map(current, &Map.put(public(&1), "isCurrent", true)) ++ Enum.map(rest, &public/1)
  end

  defp subscription(nil), do: nil

  defp subscription(%{"registrationId" => id} = p) when is_binary(id),
    do:
      if(p["registrationType"] == "FCM",
        do: Map.take(p, ~w(registrationId registrationType)),
        else: %{"registrationId" => id}
      )

  defp subscription(p) when is_map(p) do
    web = Map.take(p, ~w(endpoint keys))
    if Map.has_key?(p, "endpoint") and not is_binary(p["endpoint"]), do: throw(:invalid)

    case Map.fetch(web, "keys") do
      :error ->
        web

      {:ok, %{"p256dh" => a, "auth" => b} = keys} when is_binary(a) and is_binary(b) ->
        Map.put(web, "keys", Map.take(keys, ~w(auth p256dh)))

      _ ->
        throw(:invalid)
    end
  end

  defp subscription(_), do: throw(:invalid)
  defp validate("name", v) when is_binary(v), do: v
  defp validate("pushPlatform", v) when v in ~w(web fcm apn), do: v
  defp validate("hasPushSubscription", v) when is_boolean(v), do: v
  defp validate("pushSubscription", v), do: subscription(v)
  defp validate(_, _), do: throw(:invalid)

  def update(d, data) do
    attrs = for {k, v} <- Map.take(data, Map.keys(@fields)), into: %{}, do: {k, validate(k, v)}
    time = now()
    changes = for {k, v} <- attrs, do: {@fields[k], v}

    case Database.repo().update_all(
           from(row in Device, where: row.id == ^d.id and row.user_id == ^d.user_id),
           set: [{:updated_at, time} | changes]
         ) do
      {0, _} ->
        if find(d.user_id, d.id), do: Map.put(attrs, "updatedAt", time), else: :missing

      _ ->
        if Map.has_key?(attrs, "pushSubscription") or Map.has_key?(attrs, "hasPushSubscription") do
          track(%{
            name: "device.push_subscribed",
            properties: %{deviceId: d.id, hasPushSubscription: attrs["hasPushSubscription"]}
          })
        end

        Map.put(attrs, "updatedAt", time)
    end
  catch
    :invalid -> :invalid
  end

  def remove_owned(d) do
    case Database.repo().delete_all(
           from(row in Device, where: row.id == ^d.id and row.user_id == ^d.user_id)
         ) do
      {1, _} ->
        revoked(d.id)
        track(%{name: "device.deleted", properties: %{deviceId: d.id}})
        true

      _ ->
        false
    end
  end
end
