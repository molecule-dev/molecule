defmodule Molecule.Vector.Memory do
  @moduledoc "In-memory, ordered collections with atomic batch writes."
  use Agent
  @behaviour Molecule.AiVectorStore
  def start_link(opts), do: Agent.start_link(fn -> %{} end, Keyword.take(opts, [:name]))
  def name, do: "memory"
  defp input(params), do: params |> Jason.encode!() |> Jason.decode!()

  defp update(pid, fun) do
    case Agent.get_and_update(pid, fn state ->
           try do
             {:ok, fun.(state)}
           rescue
             e -> {e, state}
           end
         end) do
      :ok -> :ok
      e -> raise e
    end
  end

  @impl true
  def create_collection(pid, params) do
    %{"name" => name, "dimension" => d} = p = input(params)

    update(pid, fn state ->
      case state[name] do
        nil ->
          Map.put(state, name, %{
            dimension: d,
            metric: p["metric"] || "cosine",
            records: %{},
            next: 0
          })

        %{dimension: ^d} ->
          state

        c ->
          raise ArgumentError,
                "Collection \"#{name}\" already exists with dimension #{c.dimension}, cannot recreate with dimension #{d}"
      end
    end)
  end

  @impl true
  def delete_collection(pid, name), do: Agent.update(pid, &Map.delete(&1, name))
  @impl true
  def list_collections(pid), do: Agent.get(pid, &Map.keys/1) |> Enum.sort()
  defp required(c, name), do: c || raise(ArgumentError, "Collection \"#{name}\" does not exist")
  @impl true
  def upsert(pid, params) do
    %{"collection" => name, "records" => records} = input(params)

    update(pid, fn state ->
      c = required(state[name], name)

      new =
        Enum.reduce(records, c, fn record, acc ->
          id = record["id"]
          len = length(record["embedding"])

          if len != c.dimension,
            do:
              raise(
                ArgumentError,
                "Embedding for record \"#{id}\" has length #{len}, expected #{c.dimension} for collection \"#{name}\""
              )

          {order, _} = Map.get(acc.records, id, {acc.next, nil})
          row = Map.take(record, ~w(id embedding metadata content))
          %{acc | records: Map.put(acc.records, id, {order, row}), next: acc.next + 1}
        end)

      Map.put(state, name, new)
    end)
  end

  @impl true
  def delete(pid, params) do
    %{"collection" => name, "ids" => ids} = input(params)

    Agent.update(pid, fn state ->
      if state[name], do: update_in(state, [name, :records], &Map.drop(&1, ids)), else: state
    end)
  end

  @impl true
  def fetch(pid, params) do
    %{"collection" => name, "ids" => ids} = input(params)

    Agent.get(pid, fn state ->
      for id <- ids, {_, record} <- [get_in(state, [name, :records, id])], do: record
    end)
  end

  defp dot(a, b), do: Enum.zip_reduce(a, b, 0.0, fn x, y, acc -> acc + x * y end)
  defp score(a, b, "inner_product"), do: dot(a, b)

  defp score(a, b, "cosine") do
    magnitude = :math.sqrt(dot(a, a)) * :math.sqrt(dot(b, b))
    if magnitude == 0, do: 0.5, else: (dot(a, b) / magnitude + 1) / 2
  end

  defp score(a, b, "euclidean") do
    sum = Enum.zip_reduce(a, b, 0.0, fn x, y, acc -> acc + (x - y) * (x - y) end)
    1 / (1 + :math.sqrt(sum))
  end

  defp matches?(data, %{"field" => key, "operator" => op, "value" => value}) do
    x = data[key]

    Map.has_key?(data, key) and
      case op do
        "eq" -> x == value
        "ne" -> x != value
        "lt" -> is_number(x) and x < value
        "lte" -> is_number(x) and x <= value
        "gt" -> is_number(x) and x > value
        "gte" -> is_number(x) and x >= value
        "in" -> Enum.any?(value, &(&1 == x))
        _ -> raise ArgumentError, "Unsupported filter operator: \"#{op}\""
      end
  end

  @impl true
  def query(pid, params) do
    %{"collection" => name, "embedding" => vector} = p = input(params)
    c = required(Agent.get(pid, & &1[name]), name)

    rows =
      for {order, record} <- Map.values(c.records),
          Enum.all?(p["filter"] || [], &matches?(record["metadata"] || %{}, &1)),
          s = score(vector, record["embedding"], c.metric),
          is_nil(p["minScore"]) or s >= p["minScore"],
          do: {{-s, order}, %{record: record, score: s}}

    k = p["topK"] || 10

    rows
    |> Enum.sort()
    |> Enum.take(if(k < 0, do: max(0, length(rows) + k), else: k))
    |> Enum.map(&elem(&1, 1))
  end
end
