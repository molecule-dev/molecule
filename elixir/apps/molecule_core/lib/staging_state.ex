defmodule Molecule.StagingState do
  @moduledoc "Ordered, atomically replaced staging records shared with mlcl."
  alias Jason.OrderedObject
  def state_path(root), do: Path.join([root, ".molecule", "staging.json"])

  defp read(root) do
    with {:ok, bytes} <- File.read(state_path(root)),
         {:ok, obj} <- Jason.decode(bytes, objects: :ordered_objects) do
      obj
    else
      _ -> OrderedObject.new([{"version", 1}, {"environments", OrderedObject.new([])}])
    end
  end

  defp plain(v), do: v |> Jason.encode!() |> Jason.decode!()
  def load_state(root), do: plain(read(root))

  def save_state(root, state) do
    path = state_path(root)
    File.mkdir_p!(Path.dirname(path))
    tmp = path <> "." <> Ecto.UUID.generate()

    try do
      File.write!(tmp, Jason.encode!(state, pretty: true) <> "\n", [:exclusive])
      File.rename!(tmp, path)
    after
      File.rm(tmp)
    end
  end

  defp update(root, fun) do
    :global.trans(
      {{__MODULE__, Path.expand(root)}, self()},
      fn ->
        state = read(root)
        rows = state["environments"].values
        next = OrderedObject.new(fun.(rows))

        save_state(
          root,
          OrderedObject.new(
            List.keyreplace(state.values, "environments", 0, {"environments", next})
          )
        )
      end,
      [node()]
    )
  end

  def add_environment(root, record) do
    slug = record["slug"] || record[:slug]
    update(root, &List.keystore(&1, slug, 0, {slug, record}))
  end

  def remove_environment(root, slug), do: update(root, &List.keydelete(&1, slug, 0))
  def get_environment(root, slug), do: load_state(root)["environments"][slug]

  def list_environments(root) do
    read(root)["environments"]
    |> Enum.sort_by(fn {key, _} ->
      case Integer.parse(key) do
        {n, ""} when n >= 0 and n < 4_294_967_295 ->
          if Integer.to_string(n) == key, do: n, else: :string

        _ ->
          :string
      end
    end)
    |> Enum.map(fn {_, v} -> plain(v) end)
  end

  def allocate_port(root, %{start: first, end: last}) do
    used =
      for env <- list_environments(root),
          key <- ~w(api app db),
          port = env["ports"][key],
          into: MapSet.new(),
          do: port

    case first..last//1 |> Stream.reject(&MapSet.member?(used, &1)) |> Enum.take(3) do
      [api, app, db] ->
        %{api: api, app: app, db: db}

      _ ->
        raise ArgumentError,
              "No free ports available in range #{first}-#{last}. Tear down unused staging environments with 'mlcl stage down'."
    end
  end
end
