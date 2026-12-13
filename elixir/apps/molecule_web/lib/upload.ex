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
        storage_result =
          try do
            {:ok, Map.fetch!(opts, "storage").()}
          rescue
            e ->
              Molecule.Analytics.track_bond_failure(%{
                bond: "middleware-body-parser-express",
                operation: "storage",
                error: %{name: inspect(e.__struct__)}
              })

              {:error, e}
          end

        case storage_result do
          {:ok, storage} -> parse(conn, opts, storage)
          {:error, e} -> RequestBody.error(conn, 503, "storageUnavailable", Exception.message(e))
        end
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
    {:refusal, status, key, message} when is_binary(key) and key != "" ->
      full_key = if String.contains?(key, "."), do: key, else: "middleware.error." <> key

      conn
      |> put_status(status)
      |> Phoenix.Controller.json(%{error: message, errorKey: full_key})
      |> halt()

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

          {:error, reason} ->
            Molecule.Analytics.track_bond_failure(%{
              bond: "middleware-body-parser-express",
              operation: "upload",
              error: %{name: inspect(reason)}
            })

            raise "Upload storage failed"
        end
      catch
        kind, reason ->
          discard(storage, saved)
          :erlang.raise(kind, reason, __STACKTRACE__)
      after
        File.rm(path)
      end

    save(rest, storage, field, [file | saved])
  end

  defp discard({module, config}, files) do
    Enum.each(files, fn file ->
      try do
        module.delete(config, file)
      rescue
        e ->
          Molecule.Analytics.track_bond_failure(%{
            bond: "middleware-body-parser-express",
            operation: "cleanup",
            error: %{name: inspect(e.__struct__)}
          })

          :ok
      end
    end)
  end
end

defmodule MoleculeWeb.Upload.S3 do
  @moduledoc "Store validated parts under server-generated object keys."
  @behaviour MoleculeWeb.Upload
  alias Molecule.Uploads.S3
  alias Molecule.Uploads
  def name, do: "s3"
  @id ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/
  def config_from_env(env \\ System.get_env()) do
    pick = fn keys, default ->
      Enum.find_value(keys, default, fn k -> if env[k] not in [nil, ""], do: env[k] end)
    end

    timeout = fn key, default ->
      case Integer.parse(env[key] || "") do
        {t, ""} when t > 0 -> t
        _ -> default
      end
    end

    region = pick.(["AWS_S3_REGION", "AWS_REGION"], "us-east-1")

    [
      bucket: pick.(["AWS_S3_BUCKET", "BUCKET_NAME"], ""),
      region: region,
      force_path_style: env["AWS_S3_FORCE_PATH_STYLE"] == "true",
      url:
        pick.(["AWS_S3_ENDPOINT", "AWS_ENDPOINT_URL_S3"], "https://s3.#{region}.amazonaws.com"),
      access_key_id: env["AWS_ACCESS_KEY_ID"],
      secret_access_key: env["AWS_SECRET_ACCESS_KEY"],
      token: env["AWS_SESSION_TOKEN"],
      max_attempts: 3,
      connection_timeout_ms: timeout.("AWS_S3_CONNECTION_TIMEOUT_MS", 10000),
      socket_timeout_ms: timeout.("AWS_S3_SOCKET_TIMEOUT_MS", 60000)
    ]
    |> Enum.reject(fn {_, v} -> is_nil(v) end)
  end

  def register_lifecycle(opts),
    do:
      Molecule.Lifecycle.register(:readiness, %{
        name: "storage",
        critical: false,
        timeout_ms: 1000,
        description: "The S3 bucket is reachable",
        check: fn -> ping(opts) end
      })

  @impl true
  def ping(opts) do
    with {:ok, _} <- S3.head(opts, opts[:bucket], "") do
      :ok
    end
  end

  @impl true
  def store(opts, field, stream, info) do
    case Uploads.refusal(info.mime_type, info[:allow_active_types]) do
      nil -> save(opts, field, stream, info)
      e -> {:error, {e.status, e.errorKey, e.message}}
    end
  end

  defp save(opts, field, stream, info) do
    key = (opts[:key_prefix] || "") <> Ecto.UUID.generate()
    mime = Uploads.limit(info.mime_type, 255)

    cond do
      opts[:bucket] in [nil, ""] ->
        {:error, :missing_bucket}

      byte_size(key) > 1024 ->
        {:error, :key_too_long}

      true ->
        headers = [{"content-type", mime}, {"content-disposition", "attachment"}]

        headers =
          if opts[:storage_class],
            do: [{"x-amz-storage-class", opts[:storage_class]} | headers],
            else: headers

        with {:ok, bytes} <- transfer(opts, key, stream, headers) do
          {:ok,
           Map.merge(info, %{
             id: key,
             size: bytes,
             fieldname: field,
             uploaded: true,
             mimetype: mime,
             filename: Uploads.limit(info[:filename], 1023),
             encoding: Uploads.limit(info[:encoding], 1023),
             location: S3.object_url(opts, opts[:bucket], key)
           })}
        end
    end
  end

  @min_part 5 * 1024 * 1024
  defp transfer(opts, key, stream, headers) do
    size = opts[:part_size_bytes] || @min_part

    if !is_integer(size) or size < @min_part,
      do: raise(ArgumentError, "S3 parts must be at least 5 MiB")

    case Enumerable.reduce(stream, {:cont, <<>>}, fn chunk, buffer ->
           bytes = buffer <> IO.iodata_to_binary(chunk)
           if byte_size(bytes) > size, do: {:suspend, bytes}, else: {:cont, bytes}
         end) do
      {state, body} when state in [:done, :halted] ->
        with {:ok, headers} <- protect(opts, body, headers),
             {:ok, _} <- S3.put(opts, opts[:bucket], key, body, headers),
             do: {:ok, byte_size(body)}

      {:suspended, bytes, next} ->
        multipart(opts, key, headers, bytes, next, size)
    end
  end

  defp multipart(opts, key, headers, bytes, next, size) do
    alg = opts[:checksum_algorithm] || if(opts[:object_lock], do: "CRC32", else: "none")

    start =
      with {:ok, h} <- protect(opts, nil, headers),
           {:ok, r} <- S3.multipart(opts, :post, key, "", h, "?uploads="),
           {:ok, xml} <- Saxy.SimpleForm.parse_string(r.body),
           id when is_binary(id) <- field(xml, "UploadId") do
        {:ok, URI.encode(id, &URI.char_unreserved?/1)}
      end

    case start do
      {:ok, id} ->
        ctx = {opts, key, id, size, alg}

        try do
          case parts(ctx, bytes, next, 1, []) do
            {:ok, _} = success ->
              success

            error ->
              cancel(ctx)
              error
          end
        catch
          kind, reason ->
            cancel(ctx)
            :erlang.raise(kind, reason, __STACKTRACE__)
        end

      error ->
        next.({:halt, <<>>})
        error || {:error, :missing_upload_id}
    end
  end

  defp cancel({opts, key, id, _, _}),
    do: S3.multipart(opts, :delete, key, "", [], "?uploadId=" <> id)

  defp parts({_, _, _, size, _} = ctx, bytes, next, n, acc) when byte_size(bytes) > size do
    <<part::binary-size(size), tail::binary>> = bytes

    case send_part(ctx, n, part) do
      {:ok, xml} ->
        parts(ctx, tail, next, n + 1, [xml | acc])

      error ->
        next.({:halt, <<>>})
        error
    end
  end

  defp parts({opts, key, id, size, _} = ctx, bytes, next, n, acc) do
    case next.({:cont, bytes}) do
      {:suspended, buffer, resume} ->
        parts(ctx, buffer, resume, n, acc)

      {state, part} when state in [:done, :halted] ->
        with {:ok, xml} <- send_part(ctx, n, part) do
          body =
            IO.iodata_to_binary([
              "<CompleteMultipartUpload>",
              Enum.reverse([xml | acc]),
              "</CompleteMultipartUpload>"
            ])

          with {:ok, r} <-
                 S3.multipart(
                   opts,
                   :post,
                   key,
                   body,
                   [{"content-type", "application/xml"}],
                   "?uploadId=" <> id
                 ) do
            case Saxy.SimpleForm.parse_string(r.body) do
              {:ok, {"CompleteMultipartUploadResult", _, _}} ->
                {:ok, (n - 1) * size + byte_size(part)}

              _ ->
                {:error, :completion_failed}
            end
          end
        end
    end
  end

  defp send_part(_, n, _) when n > 10000, do: {:error, :too_many_parts}

  defp send_part({opts, key, id, _, alg}, n, body) do
    with {:ok, h} <- checksum(alg, body, []),
         {:ok, r} <- S3.multipart(opts, :put, key, body, h, "?partNumber=#{n}&uploadId=#{id}") do
      [tag] = Req.Response.get_header(r, "etag")

      digest =
        case h do
          [] -> ""
          [{_, value}] -> "<Checksum#{alg}>#{value}</Checksum#{alg}>"
        end

      {:ok,
       [
         "<Part><PartNumber>#{n}</PartNumber><ETag>",
         Plug.HTML.html_escape(tag),
         "</ETag>",
         digest,
         "</Part>"
       ]}
    end
  end

  defp protect(opts, body, headers) do
    lock = opts[:object_lock]
    alg = opts[:checksum_algorithm] || if(lock, do: "CRC32", else: "none")

    case lock do
      nil ->
        checksum(alg, body, headers)

      %{mode: mode, retainDays: days}
      when mode in ["GOVERNANCE", "COMPLIANCE"] and is_number(days) and days > 0 and alg != "none" ->
        date =
          DateTime.utc_now(:millisecond)
          |> DateTime.add(round(days * 86_400_000), :millisecond)
          |> DateTime.to_iso8601()

        checksum(alg, body, [
          {"x-amz-object-lock-mode", mode},
          {"x-amz-object-lock-retain-until-date", date} | headers
        ])

      _ ->
        {:error, :invalid_object_lock}
    end
  end

  defp checksum("none", _, headers), do: {:ok, headers}

  defp checksum(alg, nil, headers) when alg in ["SHA1", "SHA256", "CRC32", "CRC32C"],
    do: {:ok, [{"x-amz-checksum-algorithm", alg} | headers]}

  defp checksum(_, nil, _), do: {:error, :unsupported_checksum}

  defp checksum(alg, body, headers) do
    hash =
      case alg do
        "CRC32C" -> <<crc32c(body, 0xFFFFFFFF)::32>>
        "CRC32" -> <<:erlang.crc32(body)::32>>
        "SHA1" -> :crypto.hash(:sha, body)
        "SHA256" -> :crypto.hash(:sha256, body)
        _ -> nil
      end

    if hash,
      do: {:ok, [{"x-amz-checksum-" <> String.downcase(alg), Base.encode64(hash)} | headers]},
      else: {:error, :unsupported_checksum}
  end

  @castagnoli (for n <- 0..255 do
                 Enum.reduce(1..8, n, fn _, c ->
                   Bitwise.bxor(
                     Bitwise.bsr(c, 1),
                     if(Bitwise.band(c, 1) == 1, do: 0x82F63B78, else: 0)
                   )
                 end)
               end)
              |> List.to_tuple()
  defp crc32c(<<>>, crc), do: Bitwise.bxor(crc, 0xFFFFFFFF)

  defp crc32c(<<b, tail::binary>>, crc) do
    index = Bitwise.band(Bitwise.bxor(b, crc), 255)
    crc32c(tail, Bitwise.bxor(Bitwise.bsr(crc, 8), elem(@castagnoli, index)))
  end

  defp valid?(opts, id) when is_binary(id) and byte_size(id) <= 1024 do
    prefix = opts[:key_prefix] || ""
    String.starts_with?(id, prefix) and Regex.match?(@id, String.replace_prefix(id, prefix, ""))
  end

  defp valid?(_, _), do: false
  @impl true
  def delete(opts, file), do: delete_file(opts, file.id)

  def delete_file(opts, id) do
    if valid?(opts, id) do
      with {:ok, _} <- S3.delete(opts, opts[:bucket], id), do: :ok
    else
      :ok
    end
  end

  @impl true
  def get_file(opts, id) do
    case head_file(opts, id) do
      nil ->
        nil

      %{bytes: 0} ->
        []

      %{bytes: length, etag: etag} ->
        Stream.unfold(0, fn
          ^length ->
            nil

          offset ->
            last = min(length, offset + 1_048_576) - 1

            case S3.range(opts, id, etag, offset, last) do
              {:ok, bytes} -> {bytes, last + 1}
              {:error, reason} -> raise "S3 read failed: #{inspect(reason)}"
            end
        end)

      {:error, reason} ->
        raise "S3 read failed: #{inspect(reason)}"
    end
  end

  def head_file(opts, id) do
    if valid?(opts, id) do
      case S3.head(opts, opts[:bucket], id) do
        {:ok, resp} ->
          [size] = Req.Response.get_header(resp, "content-length")

          %{bytes: String.to_integer(size)}
          |> put(:etag, List.first(Req.Response.get_header(resp, "etag")))
          |> put(:lastModified, modified(resp))

        {:error, {:http, 404}} ->
          if ping(opts) == {:error, {:http, 404}}, do: {:error, :missing_bucket}

        error ->
          error
      end
    end
  end

  defp modified(resp) do
    if date = List.first(Req.Response.get_header(resp, "last-modified")),
      do: Req.Utils.parse_http_date!(date)
  end

  defp put(map, _, nil), do: map
  defp put(map, k, v), do: Map.put(map, k, v)

  def describe_bucket_protection(opts) do
    with {:ok, xml} <- S3.config(opts, opts[:bucket], "versioning"), {:ok, lock} <- lock(opts) do
      version = field(xml, "Status")

      %{
        versioning: if(version in ["Enabled", "Suspended"], do: version, else: "off"),
        objectLock: lock,
        checkedAt: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()
      }
    end
  end

  defp field({tag, _, [value]}, tag) when is_binary(value), do: value
  defp field({_, _, children}, tag), do: Enum.find_value(children, &field(&1, tag))
  defp field(_, _), do: nil
  defp integer(nil), do: nil
  defp integer(s), do: String.to_integer(s)

  defp lock(opts) do
    case S3.config(opts, opts[:bucket], "object-lock") do
      {:error, {:http, 404}} ->
        {:ok, %{enabled: false}}

      {:ok, xml} ->
        {:ok,
         %{enabled: field(xml, "ObjectLockEnabled") == "Enabled"}
         |> put(:mode, field(xml, "Mode"))
         |> put(:days, integer(field(xml, "Days")))
         |> put(:years, integer(field(xml, "Years")))}

      error ->
        error
    end
  end

  def bucket_protection_meets(%{versioning: version, objectLock: lock}, %{
        mode: mode,
        minDays: min
      }) do
    days = (lock[:days] || 0) + (lock[:years] || 0) * 365

    reasons =
      [
        if(version != "Enabled", do: "versioning is #{version}, not Enabled"),
        if(!lock.enabled, do: "object lock is not enabled on the bucket"),
        if(lock.enabled && !lock[:mode], do: "the bucket has no default retention rule"),
        if(lock.enabled && lock[:mode] && mode == "COMPLIANCE" && lock[:mode] != "COMPLIANCE",
          do: "default retention mode is #{lock.mode}, COMPLIANCE is required"
        ),
        if(lock.enabled && lock[:mode] && days < min,
          do: "default retention is #{days} days, at least #{min} are required"
        )
      ]
      |> Enum.reject(&is_nil/1)

    %{ok: reasons == [], reasons: reasons}
  end
end
