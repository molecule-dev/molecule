defmodule Molecule.NotificationCenter.Database do
  @behaviour Molecule.NotificationCenter
  alias Molecule.Database, as: DB
  @defaults %{"email" => true, "push" => true, "sms" => false, "channels" => %{}}
  defp table(opts), do: opts[:table_name] || "notifications"
  defp prefs(opts), do: opts[:preferences_table_name] || "notification_preferences"
  defp eq(k, v), do: %{"field" => k, "operator" => "=", "value" => v}
  defp owner(id), do: [eq("user_id", id)]
  defp flag(v), do: if(v, do: 1, else: 0)
  defp dump(nil), do: nil
  defp dump(v), do: Jason.encode!(v)
  defp object(v) when is_map(v), do: v

  defp object(s) when is_binary(s) do
    case Jason.decode(s) do
      {:ok, v} when is_map(v) -> v
      _ -> nil
    end
  end

  defp object(_), do: nil

  defp decode(row) do
    message = %{
      "id" => row["id"],
      "userId" => row["user_id"],
      "type" => row["type"],
      "title" => row["title"],
      "body" => row["body"],
      "read" => row["read"] in [true, 1],
      "createdAt" => row["created_at"]
    }

    if data = object(row["data"]), do: Map.put(message, "data", data), else: message
  end

  @impl true
  def send(opts, id, message) do
    row = %{
      "id" => Ecto.UUID.generate(),
      "created_at" => DateTime.to_iso8601(DateTime.utc_now(:millisecond)),
      "read" => 0,
      "user_id" => id,
      "type" => message["type"],
      "title" => message["title"],
      "body" => message["body"],
      "data" => dump(message["data"]),
      "channels" => dump(message["channels"])
    }

    decode(DB.create(table(opts), row).data || row)
  end

  @impl true
  def send_bulk(_, []), do: []

  def send_bulk(opts, messages) do
    all = fn -> Enum.map(messages, &send(opts, &1["userId"], &1["notification"])) end
    if DB.transactional?(), do: DB.with_transaction(all), else: all.()
  end

  @impl true
  def get_all(opts, id, query) do
    where =
      if not is_nil(query["read"]),
        do: [eq("read", flag(query["read"])) | owner(id)],
        else: owner(id)

    where =
      if query["type"] not in [nil, ""], do: [eq("type", query["type"]) | where], else: where

    limit = query["limit"] || 50
    offset = query["offset"] || 0
    order = for k <- ~w(created_at id), do: %{"field" => k, "direction" => "desc"}

    items =
      DB.find_many(table(opts), %{
        "where" => where,
        "orderBy" => order,
        "limit" => limit,
        "offset" => offset
      })

    %{
      "items" => Enum.map(items, &decode/1),
      "total" => DB.count(table(opts), where),
      "limit" => limit,
      "offset" => offset
    }
  end

  @impl true
  def get_unread_count(opts, id), do: DB.count(table(opts), [eq("read", 0) | owner(id)])
  @impl true
  def mark_read(opts, id, key),
    do: DB.update_many(table(opts), [eq("id", key) | owner(id)], %{"read" => 1}).affected > 0

  @impl true
  def mark_all_read(opts, id) do
    DB.update_many(table(opts), [eq("read", 0) | owner(id)], %{"read" => 1})
    :ok
  end

  @impl true
  def delete(opts, id, key),
    do: DB.delete_many(table(opts), [eq("id", key) | owner(id)]).affected > 0

  @impl true
  def get_preferences(opts, id) do
    case DB.find_one(prefs(opts), owner(id)) do
      nil ->
        @defaults

      row ->
        %{
          "email" => row["email"] in [1, true],
          "push" => row["push"] in [1, true],
          "sms" => row["sms"] in [1, true],
          "channels" => object(row["channels"]) || %{}
        }
    end
  end

  defp fields(data) do
    for {k, v} <- Map.take(data, Map.keys(@defaults)),
        into: %{},
        do: {k, if(k == "channels", do: dump(v), else: flag(v))}
  end

  @impl true
  def set_preferences(opts, id, patch) do
    table = prefs(opts)
    where = owner(id)

    update = fn ->
      data = fields(patch)
      if map_size(data) > 0, do: DB.update_many(table, where, data)
    end

    if DB.find_one(table, where) do
      update.()
    else
      try do
        DB.create(
          table,
          Map.merge(fields(Map.merge(@defaults, patch)), %{
            "id" => Ecto.UUID.generate(),
            "user_id" => id
          })
        )
      rescue
        e -> if DB.find_one(table, where), do: update.(), else: reraise(e, __STACKTRACE__)
      end
    end

    :ok
  end
end
