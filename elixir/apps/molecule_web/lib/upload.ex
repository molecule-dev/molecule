defmodule MoleculeWeb.Upload do
  @moduledoc "Route-scoped multipart parsing with byte limits and compensating storage deletion."
  import Plug.Conn
  alias MoleculeWeb.{RequestBody, BodyParser}
  @callback store(term(), String.t(), Enumerable.t(), map()) :: {:ok, map()} | {:error, term()}
  @callback delete(term(), map()) :: term()
  @callback get_file(term(), String.t()) :: Enumerable.t() | nil
  @callback ping(term()) :: term()
  @optional_callbacks get_file: 2, ping: 1

  def format_limit(bytes) when bytes >= 1_048_576, do: units(bytes, 1_048_576) <> " MB"
  def format_limit(bytes) when bytes >= 1024, do: units(bytes, 1024) <> " KB"
  def format_limit(bytes), do: "#{bytes} B"

  defp units(n, unit) do
    tenths = div(n * 10 + div(unit, 2), unit)
    if rem(tenths, 10) == 0, do: to_string(div(tenths, 10)), else: to_string(tenths / 10)
  end

  def accepts?(types, _) when types in [nil, []], do: true

  def accepts?(types, mime) do
    declared = mime |> String.split(";", parts: 2) |> hd() |> String.trim() |> String.downcase()

    Enum.any?(types, fn type ->
      type = String.downcase(String.trim(type))

      if String.ends_with?(type, "/*"),
        do: String.starts_with?(declared, String.replace_suffix(type, "*", "")),
        else: declared == type
    end)
  end

  def factory(options) do
    opts = Map.merge(BodyParser.limits(), options)
    field = Map.fetch!(opts, "field")

    fn conn ->
      if Regex.match?(~r/^multipart\/form-data(?:\s*;|$)/i, RequestBody.content_type(conn)) do
        storage = Map.fetch!(opts, "storage").()
        parse(conn, opts, storage)
      else
        RequestBody.error(
          conn,
          415,
          "notMultipart",
          ~s(Send the file as multipart/form-data in the "#{field}" field.)
        )
      end
    end
  end

  defp parse(conn, opts, storage) do
    {conn, fields, files} = read_parts(conn, opts)
    field = opts["field"]

    if files == [] and opts["required"] != false do
      RequestBody.error(conn, 400, "fileMissing", ~s(Send a file in the "#{field}" field.))
    else
      saved = save(files, storage, field, [])

      conn
      |> RequestBody.put_body(fields)
      |> BodyParser.put_uploads(field, saved)
      |> register_before_send(fn response ->
        if response.status >= 400 do
          listed = BodyParser.uploads(response, field)
          discard(storage, Enum.filter(saved, &(&1 in listed)))
        end

        response
      end)
    end
  catch
    {:refusal, status, "uploads.error." <> _ = key, message} ->
      conn
      |> put_status(status)
      |> Phoenix.Controller.json(%{error: message, errorKey: key})
      |> halt()

    {:refusal, status, key, message} ->
      RequestBody.error(conn, status, key, message)

    :malformed ->
      RequestBody.refuse(conn, 400)

    :large ->
      RequestBody.refuse(conn, 413)
  end

  defp read_parts(conn, opts) do
    case Plug.Conn.Utils.content_type(RequestBody.content_type(conn)) do
      {:ok, "multipart", "form-data", %{"boundary" => boundary}}
      when byte_size(boundary) in 1..70 ->
        parts(conn, opts, %{}, 0, [])

      _ ->
        throw(:malformed)
    end
  rescue
    _ in [MatchError, ArgumentError, Plug.Conn.InvalidHeaderError, Plug.BadRequestError] ->
      throw(:malformed)

    e in RuntimeError ->
      if String.starts_with?(e.message, "invalid multipart"),
        do: throw(:malformed),
        else: reraise(e, __STACKTRACE__)
  end

  defp parts(conn, opts, fields, count, files) do
    case read_part_headers(conn, length: 16384, read_length: 16384) do
      {:done, conn} ->
        {conn, fields, Enum.reverse(files)}

      {:ok, headers, conn} ->
        headers = Map.new(headers)
        [_, raw] = String.split(headers["content-disposition"] || "", ";", parts: 2)
        params = Plug.Conn.Utils.params(raw)
        name = params["name"] || throw(:malformed)

        if params["filename"] do
          type = headers["content-type"] || "application/octet-stream"
          validate!(opts, name, type, length(files))
          file = Plug.Upload.random_file!("molecule")

          conn =
            File.open!(file, [:write, :binary], fn io ->
              stream(conn, io, opts["maxFileBytes"], 0)
            end)

          filename = params["filename"] |> String.replace("\\", "/") |> Path.basename()

          info = %{
            filename: filename,
            mime_type: type,
            encoding: headers["content-transfer-encoding"] || "7bit"
          }

          parts(conn, opts, fields, count, [{file, info} | files])
        else
          if count >= opts["maxFields"], do: throw(:large)
          limit = opts["maxFieldBytes"]

          case read_part_body(conn, length: limit + 1, read_length: 65536) do
            {:ok, value, c} when byte_size(value) <= limit ->
              parts(c, opts, Map.put(fields, name, value), count + 1, files)

            _ ->
              throw(:large)
          end
        end

      _ ->
        throw(:malformed)
    end
  end

  defp stream(conn, io, limit, used) do
    case read_part_body(conn, length: 65536, read_length: 65536) do
      {status, data, c} ->
        total = used + byte_size(data)

        if total > limit,
          do:
            throw(
              {:refusal, 413, "fileTooLarge", "The file is larger than #{format_limit(limit)}."}
            )

        :ok = IO.binwrite(io, data)
        if status == :more, do: stream(c, io, limit, total), else: c

      _ ->
        throw(:malformed)
    end
  end

  defp validate!(opts, name, type, count) do
    field = opts["field"]
    max_files = opts["maxFiles"] || 1

    cond do
      name != field ->
        throw(
          {:refusal, 400, "unexpectedFile",
           ~s(Send the file in the "#{field}" field, not "#{name}".)}
        )

      count >= max_files ->
        throw({:refusal, 413, "tooManyFiles", "Too many files. The limit is #{max_files}."})

      not accepts?(opts["types"], type) ->
        throw(
          {:refusal, 415, "fileTypeNotAllowed",
           "This file type is not allowed. Allowed types: " <>
             Enum.join(opts["types"], ", ") <> "."}
        )

      true ->
        :ok
    end
  end

  defp save([], _, _, saved), do: Enum.reverse(saved)

  defp save([{path, info} | rest], {module, config} = storage, field, saved) do
    file =
      try do
        case module.store(config, field, File.stream!(path, 65536), info) do
          {:ok, file} ->
            file

          {:error, {status, key, message}} when status in 400..499 ->
            throw({:refusal, status, key, message})

          {:error, _} ->
            raise "Upload storage failed"
        end
      catch
        kind, reason ->
          discard(storage, saved)
          :erlang.raise(kind, reason, __STACKTRACE__)
      end

    save(rest, storage, field, [file | saved])
  end

  defp discard({module, config}, files), do: Enum.each(files, &module.delete(config, &1))
end

defmodule MoleculeWeb.Upload.S3 do
  @moduledoc "Store validated parts under server-generated object keys."
  @behaviour MoleculeWeb.Upload
  alias Molecule.Uploads.S3
  @impl true
  def store(opts, field, stream, info) do
    case Molecule.Uploads.refusal(info.mime_type, info[:allow_active_types]) do
      nil -> save(opts, field, stream, info)
      e -> {:error, {e.status, e.errorKey, e.message}}
    end
  end

  defp save(opts, field, stream, info) do
    key = Ecto.UUID.generate()
    body = Enum.to_list(stream) |> IO.iodata_to_binary()

    with {:ok, _} <- S3.put(opts, Keyword.fetch!(opts, :bucket), key, body) do
      {:ok,
       Map.merge(info, %{
         id: key,
         size: byte_size(body),
         fieldname: field,
         uploaded: true,
         mimetype: info.mime_type
       })}
    end
  end

  @impl true
  def delete(opts, file), do: S3.delete(opts, Keyword.fetch!(opts, :bucket), file.id)
end
