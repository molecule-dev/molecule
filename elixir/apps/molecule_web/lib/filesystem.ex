defmodule Molecule.Uploads.Filesystem do
  @moduledoc "Stream parts to an exclusive temporary file and publish only completed UUID uploads."
  @behaviour MoleculeWeb.Upload
  alias Molecule.Uploads
  @id ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/
  def name, do: "filesystem"

  def upload_path(opts) do
    path = Path.expand(opts[:path] || System.get_env("FILE_UPLOAD_PATH") || "uploads")

    unless File.dir?(path) do
      File.mkdir_p!(path)
      File.write(Path.join(path, ".gitignore"), "*\n", [:exclusive])
    end

    path
  end

  def register_lifecycle(opts),
    do:
      Molecule.Lifecycle.register(:readiness, %{
        name: "storage",
        critical: false,
        timeout_ms: 1000,
        description: "The upload directory is writable",
        check: fn -> ping(opts) end
      })

  @impl true
  def ping(opts) do
    case File.stat!(upload_path(opts)) do
      %{type: :directory, access: a} when a in [:write, :read_write] -> :ok
      _ -> {:error, :eacces}
    end
  end

  defp path(opts, id) when is_binary(id) do
    if Regex.match?(@id, id), do: Path.join(upload_path(opts), id)
  end

  defp path(_, _), do: nil

  defp limit(name, n) do
    bytes = :unicode.characters_to_binary(name || "", :utf8, :utf16)
    prefix = binary_part(bytes, 0, min(n * 2, byte_size(bytes)))

    case :unicode.characters_to_binary(prefix, :utf16, :utf8) do
      {:incomplete, part, _} -> part <> "�"
      data -> data
    end
  end

  @impl true
  def store(opts, field, stream, info) do
    case Uploads.refusal(info.mime_type, info[:allow_active_types]) do
      nil -> write(opts, field, stream, info)
      e -> {:error, {e.status, e.errorKey, e.message}}
    end
  end

  defp write(opts, field, stream, info) do
    id = Ecto.UUID.generate()
    dest = path(opts, id)
    part = dest <> ".part"

    file = %{
      id: id,
      filename: limit(info[:filename], 1023),
      fieldname: field,
      encoding: limit(info[:encoding], 1023),
      mimetype: limit(info.mime_type, 255),
      uploaded: true
    }

    case File.open(part, [:write, :exclusive, :binary, :raw]) do
      {:ok, fd} ->
        try do
          size =
            try do
              Enum.reduce(stream, 0, fn chunk, n ->
                :ok = :file.write(fd, chunk)
                n + IO.iodata_length(chunk)
              end)
            after
              :ok = File.close(fd)
            end

          with :ok <- File.ln(part, dest), do: {:ok, Map.put(file, :size, size)}
        after
          File.rm(part)
        end

      error ->
        error
    end
  end

  @impl true
  def delete(opts, %{id: id}), do: delete_file(opts, id)

  def delete_file(opts, id) do
    case path(opts, id) do
      nil ->
        :ok

      file ->
        case File.lstat(file) do
          {:ok, %{type: :regular}} -> File.rm(file)
          {:ok, _} -> :ok
          error -> error
        end
    end
  end

  def abort_upload(opts, file) do
    if file[:uploaded], do: delete(opts, file)
    :ok
  end

  @impl true
  def get_file(opts, id) do
    with file when is_binary(file) <- path(opts, id),
         {:ok, %{type: :regular} = stat} <- File.lstat(file) do
      Stream.resource(
        fn -> open(file, stat) end,
        fn fd ->
          case :file.read(fd, 65536) do
            :eof -> {:halt, fd}
            {:ok, bytes} -> {[bytes], fd}
            {:error, reason} -> raise File.Error, reason: reason, action: "read", path: file
          end
        end,
        &File.close/1
      )
    else
      nil ->
        nil

      {:ok, _} ->
        nil

      {:error, reason} when reason in [:enoent, :enotdir, :enametoolong] ->
        nil

      {:error, reason} ->
        raise File.Error, reason: reason, action: "inspect", path: path(opts, id)
    end
  end

  defp open(file, stat) do
    fd = File.open!(file, [:read, :binary, :raw])

    with {:ok, record} <- :file.read_file_info(fd),
         %{type: :regular, inode: i, major_device: d}
         when i == stat.inode and d == stat.major_device <- File.Stat.from_record(record) do
      fd
    else
      _ ->
        File.close(fd)
        raise File.Error, reason: :enoent, action: "open", path: file
    end
  end

  def get_file_stream(opts, id) do
    if !path(opts, id), do: raise(ArgumentError, "Invalid file ID")
    get_file(opts, id) || raise("ENOENT: no stored file has the id #{id}")
  end
end
