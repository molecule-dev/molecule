defmodule Molecule.Uploads.Mirror do
  @moduledoc "Replicate one input across ordered targets. Required failures roll back every successful copy."
  @behaviour MoleculeWeb.Upload
  @valid ~r/\A[A-Za-z0-9_-]{1,32}\z/
  def name, do: "mirror"

  def new(opts) do
    targets = opts[:targets]

    unless is_list(targets) and targets != [],
      do: raise(ArgumentError, "uploads-mirror: `targets` must list at least one upload provider")

    Enum.reduce(targets, MapSet.new(), fn t, names ->
      name = t[:name]

      unless is_binary(name) and Regex.match?(@valid, name),
        do:
          raise(
            ArgumentError,
            "uploads-mirror: target name #{Jason.encode!(name)} must match [A-Za-z0-9_-]{1,32}"
          )

      if MapSet.member?(names, name),
        do: raise(ArgumentError, ~s(uploads-mirror: duplicate target name "#{name}"))

      unless match?({_, _}, t[:provider]) and Code.ensure_loaded?(elem(t.provider, 0)) and
               function_exported?(elem(t.provider, 0), :store, 4),
             do: raise(ArgumentError, ~s(uploads-mirror: target "#{name}" has no upload provider))

      MapSet.put(names, name)
    end)

    %{
      targets: Enum.map(targets, &Map.put(&1, :required, &1[:required] != false)),
      on_failure: opts[:on_target_failure]
    }
  end

  def targets(config), do: Enum.map(config.targets, &Map.take(&1, [:name, :required]))

  def encode_mirror_id(copies),
    do:
      "mir1." <>
        Base.url_encode64(Jason.encode!(Enum.map(copies, &[&1.target, &1.id])), padding: false)

  def parse_id("mir1." <> data) do
    with true <- Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, data),
         {:ok, bytes} <- Base.url_decode64(data, padding: false),
         {:ok, entries} when is_list(entries) and entries != [] <- Jason.decode(bytes) do
      copies =
        for [name, key] <- entries,
            is_binary(name),
            Regex.match?(@valid, name),
            is_binary(key) and key != "",
            do: %{target: name, id: key}

      if length(copies) == length(entries) and
           length(Enum.uniq_by(copies, & &1.target)) == length(entries),
         do: copies
    else
      _ -> nil
    end
  end

  def parse_id(_), do: nil
  def mirror_id?(id), do: not is_nil(parse_id(id))

  defp copies(config, id) do
    parse_id(id) || Enum.map(config.targets, &%{target: &1.name, id: id})
  end

  defp ordered(config, id) do
    order = config.targets |> Enum.with_index() |> Map.new(fn {t, i} -> {t.name, i} end)
    Enum.sort_by(copies(config, id), &Map.get(order, &1.target, map_size(order)))
  end

  defp target(config, name), do: Enum.find(config.targets, &(&1.name == name))

  defp attempt(config, name, _op, fun) do
    t = target(config, name)
    if !t, do: raise(~s(uploads-mirror: the id names target "#{name}", which is not configured))
    {mod, opts} = t.provider

    case fun.(mod, opts) do
      {:error, e} -> {:error, e}
      {:ok, v} -> {:ok, v}
      v -> {:ok, v}
    end
  rescue
    e -> {:error, e}
  end

  defp run(config, name, op, fun) do
    case attempt(config, name, op, fun) do
      {:error, e} = failure ->
        Molecule.Analytics.track_bond_failure(%{bond: "uploads-mirror", operation: op, error: e})

        if config.on_failure && op != "head" do
          try do
            config.on_failure.(%{target: name, operation: op, error: e})
          rescue
            _ -> :ok
          end
        end

        failure

      ok ->
        ok
    end
  end

  @impl true
  def store(config, field, stream, info) do
    dir = Path.join(System.tmp_dir!(), "mirror-" <> Ecto.UUID.generate())
    File.mkdir!(dir)
    path = Path.join(dir, "source")

    try do
      File.chmod!(dir, 0o700)
      Enum.into(stream, File.stream!(path, [:write, :exclusive], 65536))
      size = File.stat!(path).size

      results =
        for t <- config.targets do
          {t,
           run(config, t.name, "upload", fn mod, opts ->
             mod.store(opts, field, File.stream!(path, 65536), info)
           end)}
        end

      copies = for {t, {:ok, file}} <- results, do: %{target: t.name, id: file.id}
      failures = for {t, {:error, e}} <- results, t.required or copies == [], do: e

      if failures == [] do
        sizes = for {_, {:ok, file}} <- results, do: file[:size] || 0

        {:ok,
         %{
           id: encode_mirror_id(copies),
           fieldname: field,
           filename: info[:filename] || "",
           encoding: info[:encoding],
           mimetype: info.mime_type,
           size: Enum.max([size | sizes]),
           uploaded: true
         }}
      else
        for {t, {:ok, file}} <- results,
            do: run(config, t.name, "delete", fn mod, opts -> mod.delete(opts, file) end)

        {:error, hd(failures)}
      end
    after
      File.rm(path)
      File.rmdir(dir)
    end
  end

  @impl true
  def get_file(config, id) do
    result =
      Enum.reduce_while(ordered(config, id), nil, fn c, first ->
        case run(config, c.target, "get", fn mod, opts ->
               unless function_exported?(mod, :get_file, 2),
                 do:
                   raise(~s|uploads-mirror: target "#{c.target}" cannot read files (no getFile)|)

               mod.get_file(opts, c.id)
             end) do
          {:ok, nil} -> {:cont, first}
          {:ok, stream} -> {:halt, {:ok, stream}}
          {:error, _} = failure -> {:cont, first || failure}
        end
      end)

    case result do
      nil -> nil
      {:ok, stream} -> stream
      {:error, %{__exception__: true} = e} -> raise e
      {:error, e} -> raise inspect(e)
    end
  end

  @impl true
  def delete(config, file), do: remove(config, file, "delete")
  def delete_file(config, id), do: delete(config, %{id: id})
  def abort_upload(config, file), do: remove(config, file, "abort")

  defp remove(config, file, op) do
    errors =
      for c <- ordered(config, file.id),
          {:error, e} <- [
            run(config, c.target, op, fn mod, opts ->
              f = %{file | id: c.id}

              if op == "abort" and function_exported?(mod, :abort_upload, 2),
                do: mod.abort_upload(opts, f),
                else: mod.delete(opts, f)
            end)
          ],
          is_nil(target(config, c.target)) or target(config, c.target).required,
          do: e

    if errors == [], do: :ok, else: {:error, hd(errors)}
  end

  def locate(config, id) do
    for c <- copies(config, id) do
      present =
        with %{provider: {mod, _}} <- target(config, c.target),
             true <- function_exported?(mod, :head_file, 2),
             {:ok, v} <- run(config, c.target, "head", fn m, opts -> m.head_file(opts, c.id) end) do
          not is_nil(v)
        else
          _ -> "unknown"
        end

      Map.put(c, :present, present)
    end
  end
end
