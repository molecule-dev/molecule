defmodule Molecule.Secrets.Env do
  defp parse(content) do
    for line <- String.split(content, "\n"),
        trimmed = String.trim(line),
        not String.starts_with?(trimmed, "#"),
        [key, value] <- [String.split(trimmed, "=", parts: 2)],
        key != "",
        into: %{} do
      {String.trim(key), unquote_value(String.trim(value))}
    end
  end

  defp unquote_value(<<quote, rest::binary>> = whole) when quote in [34, 39] do
    value =
      if String.ends_with?(rest, <<quote>>),
        do: binary_part(rest, 0, byte_size(rest) - 1),
        else: whole

    if quote == 34 do
      Regex.replace(~r/\\([nrt"\\])/, value, fn _, c ->
        Map.get(%{"n" => "\n", "r" => "\r", "t" => "\t"}, c, c)
      end)
    else
      value
    end
  end

  defp unquote_value(value), do: value
  @behaviour Molecule.Secrets
  defp layers(opts), do: opts[:layers] || [opts[:path] || ".env"]

  defp read(path) do
    case File.read(path) do
      {:ok, text} -> parse(text)
      {:error, :enoent} -> %{}
      {:error, reason} -> raise File.Error, reason: reason, action: "read", path: path
    end
  end

  defp load(opts),
    do: Enum.reduce(layers(opts), %{}, fn path, acc -> Map.merge(acc, read(path)) end)

  def available?(_opts), do: true
  @impl true
  def get(opts, key) do
    env = System.get_env(key)
    if is_nil(env) or opts[:override] == true, do: Map.get(load(opts), key, env), else: env
  end

  @impl true
  def get_many(opts, keys) do
    values = load(opts)

    Map.new(keys, fn k ->
      env = System.get_env(k)
      {k, if(is_nil(env) or opts[:override] == true, do: Map.get(values, k, env), else: env)}
    end)
  end

  @impl true
  def sync_to_env(opts, keys) do
    values = load(opts)

    for k <- keys,
        Map.has_key?(values, k),
        opts[:override] == true or is_nil(System.get_env(k)),
        do: System.put_env(k, values[k])

    :ok
  end

  def set(opts, key, value) when is_binary(value), do: update(opts, key, value)
  def delete(opts, key), do: update(opts, key, nil)

  defp quote_value(value) do
    if Regex.match?(~r/[\s"'#\\]/u, value) do
      escaped =
        value
        |> String.replace("\\", "\\\\")
        |> String.replace("\n", "\\n")
        |> String.replace("\r", "\\r")
        |> String.replace("\t", "\\t")
        |> String.replace("\"", "\\\"")

      "\"" <> escaped <> "\""
    else
      value
    end
  end

  defp target(path, 0), do: raise(File.Error, reason: :eloop, action: "resolve", path: path)

  defp target(path, left) do
    case File.read_link(path) do
      {:ok, link} -> target(Path.expand(link, Path.dirname(path)), left - 1)
      {:error, reason} when reason in [:einval, :enoent] -> path
      {:error, reason} -> raise File.Error, reason: reason, action: "resolve", path: path
    end
  end

  defp update(opts, key, value) do
    unless Regex.match?(~r/\A[A-Za-z_][A-Za-z0-9_]*\z/, key),
      do: raise(ArgumentError, "Invalid environment variable name.")

    if value && String.contains?(value, <<0>>),
      do: raise(ArgumentError, "Environment variables cannot contain NUL.")

    path = layers(opts) |> List.last() |> Path.expand() |> target(40)

    :global.trans({{__MODULE__, path}, self()}, fn ->
      current = read(path)
      values = if is_nil(value), do: Map.delete(current, key), else: Map.put(current, key, value)
      data = Enum.map_join(values, "\n", fn {k, v} -> k <> "=" <> quote_value(v) end) <> "\n"
      temp = path <> "." <> Ecto.UUID.generate() <> ".tmp"
      file = File.open!(temp, [:write, :exclusive, :binary])

      try do
        try do
          File.chmod!(temp, 0o600)
          :ok = IO.binwrite(file, data)
          :ok = :file.sync(file)
        after
          File.close(file)
        end

        File.rename!(temp, path)
      after
        File.rm(temp)
      end

      if is_nil(value), do: System.delete_env(key), else: System.put_env(key, value)
    end)
  end
end
