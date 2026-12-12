defmodule Molecule.Uploads do
  @moduledoc "Route-scoped upload policy, late-bound storage and safe download headers."
  alias MoleculeWeb.BodyParser
  alias Molecule.Bond
  import Plug.Conn

  @blocked MapSet.new(
             ~w(text/html application/xhtml+xml application/javascript text/javascript application/x-javascript image/svg+xml text/xml application/xml)
           )
  @inline MapSet.new(~w(image/png image/jpeg image/gif image/webp image/avif text/plain))
  defmodule UploadAbortedError do
    defexception message: "Upload was aborted."
  end

  defmodule UploadRefusedError do
    defexception [:message, :errorKey, :values, status: 415]
  end

  def limit(name, n) do
    bytes = :unicode.characters_to_binary(name || "", :utf8, :utf16)
    prefix = binary_part(bytes, 0, min(n * 2, byte_size(bytes)))

    case :unicode.characters_to_binary(prefix, :utf16, :utf8) do
      {:incomplete, part, _} -> part <> "�"
      data -> data
    end
  end

  def set_provider(provider), do: Bond.bond("uploads", provider)

  def get_provider,
    do:
      Bond.get("uploads") ||
        raise(ArgumentError, "Upload provider not configured. Call setProvider() first.")

  def has_provider?, do: Bond.bonded?("uploads")

  def get_file(id) do
    {mod, config} = get_provider()
    mod.get_file(config, id)
  end

  def blocked_types, do: @blocked
  def inline_types, do: @inline

  def base_type(type),
    do: type |> String.split(";", parts: 2) |> hd() |> String.trim() |> String.downcase()

  def blocked?(type) do
    base = base_type(type)
    sub = List.last(String.split(base, "/", parts: 2))

    MapSet.member?(@blocked, base) or String.ends_with?(sub, "+xml") or
      Regex.match?(~r/javascript|ecmascript|jscript|livescript/, sub)
  end

  def inline?(type) do
    base = base_type(type)
    MapSet.member?(@inline, base) or Regex.match?(~r/^(audio|video)\/[\w.+-]+$/, base)
  end

  def refusal(type, allow \\ false) do
    if allow !== true and blocked?(type) do
      type = base_type(type)

      %UploadRefusedError{
        errorKey: "uploads.error.fileTypeBlocked",
        message: "Files of type #{type} cannot be uploaded.",
        values: %{"type" => type}
      }
    end
  end

  def receive_uploads(options) do
    allow = options["allowActiveTypes"] === true

    if listed = !allow && Enum.find(options["types"] || [], &blocked?/1),
      do:
        raise(
          ArgumentError,
          "receiveUploads() lists #{listed}, a type a browser runs. Pass allowActiveTypes: true to store it, and serve those files with sendUpload()."
        )

    opts =
      options
      |> Map.delete("allowActiveTypes")
      |> Map.put("storage", fn -> {__MODULE__, {get_provider(), allow}} end)

    BodyParser.upload_parser(opts)
  end

  def get_uploads(conn, field \\ nil), do: BodyParser.uploads(conn, field)

  def discard_uploads(conn) do
    {mod, config} = get_provider()

    Enum.reduce(conn.private[:uploads] || [], conn, fn {name, files}, acc ->
      kept =
        Enum.reject(files, fn file ->
          try do
            case mod.delete(config, file) do
              {:error, _} -> false
              _ -> true
            end
          rescue
            _ -> false
          end
        end)

      BodyParser.put_uploads(acc, name, kept)
    end)
  end

  @behaviour MoleculeWeb.Upload
  @impl true
  def store({{mod, opts}, allow}, field, stream, info) do
    if error = refusal(info.mime_type, allow) do
      {:error, {error.status, error.errorKey, error.message}}
    else
      info = if allow, do: Map.put(info, :allow_active_types, true), else: info
      mod.store(opts, field, stream, info)
    end
  end

  @impl true
  def delete({{mod, opts}, _}, file), do: mod.delete(opts, file)

  # Node caps the name in UTF-16 code units, replacing a split surrogate.
  defp filename(name) do
    case :unicode.characters_to_binary(name, :utf8, {:utf16, :big}) do
      <<prefix::binary-size(400), _::binary>> ->
        case :unicode.characters_to_binary(prefix, {:utf16, :big}, :utf8) do
          {:incomplete, part, _} -> part <> "�"
          part -> part
        end

      _ ->
        name
    end
  end

  defp disposition(kind, name) when name in [nil, ""], do: kind

  defp disposition(kind, name) do
    name = filename(name)

    ascii =
      for <<n::16 <- :unicode.characters_to_binary(name, :utf8, {:utf16, :big})>>,
        into: "",
        do: if(n in 32..126 and n not in [34, 92, 37], do: <<n>>, else: "_")

    encoded = URI.encode(name, fn c -> URI.char_unreserved?(c) or c in ~c"!'()*" end)
    kind <> "; filename=\"" <> ascii <> "\"; filename*=UTF-8''" <> encoded
  end

  def headers(options) do
    inline = options["inline"] === true && options["type"] && inline?(options["type"])

    fields = %{
      "content-type" =>
        if(inline, do: base_type(options["type"]), else: "application/octet-stream"),
      "content-disposition" =>
        disposition(if(inline, do: "inline", else: "attachment"), options["filename"]),
      "x-content-type-options" => "nosniff",
      "content-security-policy" => "sandbox; default-src 'none'"
    }

    if options["size"],
      do: Map.put(fields, "content-length", to_string(options["size"])),
      else: fields
  end

  def send_upload(conn, stream, options \\ %{}) do
    response =
      Enum.reduce(headers(options), conn, fn {key, v}, c -> put_resp_header(c, key, v) end)
      |> send_chunked(200)

    Enum.reduce_while(stream, response, fn bytes, c ->
      case chunk(c, bytes) do
        {:ok, c} -> {:cont, c}
        {:error, _} -> raise UploadAbortedError
      end
    end)
  end
end
