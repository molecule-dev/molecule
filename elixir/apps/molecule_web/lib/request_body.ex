defmodule MoleculeWeb.RequestBody do
  @moduledoc "Bounded form and JSON requests. Multipart data remains unread for the route's upload parser."
  import Plug.Conn
  @limit 2 * 1024 * 1024

  def url_encoded?(value),
    do: Regex.match?(~r/^application\/x-www-form-urlencoded(?:\s*;|$)/i, value || "")

  def multipart?(value), do: Regex.match?(~r/^multipart\//i, value || "")
  def content_type(conn), do: List.first(get_req_header(conn, "content-type"), "")

  def parse(conn) do
    type = content_type(conn)

    cond do
      url_encoded?(type) -> read(conn, @limit, &form/2)
      multipart?(type) -> put_body(conn, %{})
      true -> json(conn, %{"limit" => @limit, "raw" => true})
    end
  end

  def factory(opts \\ %{}), do: fn conn -> json(conn, opts || %{}) end

  def tag_json_body_error(conn, status, type, message \\ nil) do
    put_private(conn, :json_body_error, %{status: status, type: type, message: message})
  end

  def bytes(n) when is_integer(n) and n >= 0, do: n

  def bytes(s) when is_binary(s) do
    case Regex.run(~r/^(\d+(?:\.\d+)?)\s*(tb|gb|mb|kb|b|)$/i, String.trim(s),
           capture: :all_but_first
         ) do
      [n, unit] ->
        {value, _} = Float.parse(n)

        mult =
          Map.get(
            %{
              "kb" => 1024,
              "mb" => 1_048_576,
              "gb" => 1_073_741_824,
              "tb" => 1_099_511_627_776
            },
            String.downcase(unit),
            1
          )

        floor(value * mult)

      _ ->
        raise ArgumentError, "Invalid byte limit: #{inspect(s)}"
    end
  end

  defp decompress(conn, body, opts) do
    case get_req_header(conn, "content-encoding") |> List.first() do
      enc when enc in [nil, "", "identity"] ->
        {:ok, body}

      enc ->
        if opts["inflate"] == false do
          {:error, 415, "encoding.unsupported", "Content encoding is not supported."}
        else
          case String.downcase(String.trim(enc)) do
            "gzip" ->
              try do
                {:ok, :zlib.gunzip(body)}
              rescue
                _ -> {:error, 400, "badRequest", "Bad request."}
              end

            "deflate" ->
              try do
                {:ok, :zlib.uncompress(body)}
              rescue
                _ -> {:error, 400, "badRequest", "Bad request."}
              end

            _ ->
              {:error, 415, "encoding.unsupported", "Content encoding is not supported."}
          end
        end
    end
  end

  defp json(conn, opts) do
    {type, params} =
      case Plug.Conn.Utils.content_type(content_type(conn)) do
        {:ok, a, b, p} -> {a <> "/" <> b, p}
        _ -> {"", %{}}
      end

    accepted = List.wrap(opts["type"] || "application/json")
    charset = String.downcase(params["charset"] || "utf-8")

    cond do
      not Enum.any?(accepted, &(&1 in [type, "*/*"] or MoleculeWeb.Upload.accepts?([&1], type))) ->
        put_body(conn, %{})

      charset != "utf-8" ->
        refuse(conn, 415)

      true ->
        read(conn, bytes(opts["limit"] || 102_400), fn c, raw_body ->
          case decompress(c, raw_body, opts) do
            {:error, status, key, msg} ->
              c
              |> tag_json_body_error(status, key, msg)
              |> error(status, key, msg)

            {:ok, body} ->
              c = if body != "", do: put_private(c, :raw_body, body), else: c

              verify_res =
                case opts["verify"] do
                  fun when is_function(fun, 2) ->
                    try do
                      fun.(c, body)
                      :ok
                    rescue
                      e -> {:error, e}
                    end

                  _ ->
                    :ok
                end

              case verify_res do
                {:error, e} ->
                  c
                  |> tag_json_body_error(403, "entity.verify.failed", Exception.message(e))
                  |> error(403, "verifyFailed", Exception.message(e))

                :ok ->
                  case Jason.decode(body) do
                    _ when body == "" ->
                      put_body(c, %{})

                    {:ok, decoded} ->
                      decoded =
                        case opts["reviver"] do
                          fun when is_function(fun, 1) -> fun.(decoded)
                          _ -> decoded
                        end

                      cond do
                        is_map(decoded) ->
                          put_body(c, decoded)

                        is_list(decoded) ->
                          put_body(c, %{"_json" => decoded})

                        opts["strict"] == false ->
                          put_body(c, %{"_json" => decoded})

                        true ->
                          c
                          |> tag_json_body_error(400, "entity.parse.failed")
                          |> refuse(400)
                      end

                    _ ->
                      c
                      |> tag_json_body_error(400, "entity.parse.failed")
                      |> refuse(400)
                  end
              end
          end
        end)
    end
  end

  defp read(conn, limit, handler) do
    case read_all(conn, limit, [], 0) do
      {:ok, data, c} -> handler.(c, data)
      {:error, :too_large, c} -> c |> tag_json_body_error(413, "entity.too.large") |> refuse(413)
      {:error, :closed, c} -> halt(c)
      {:error, _, c} -> refuse(c, 400)
    end
  end

  defp read_all(conn, limit, acc, size) do
    remaining = limit - size + 1

    case read_body(conn, length: remaining, read_length: min(remaining, 1_000_000)) do
      {:ok, chunk, c} ->
        total = size + byte_size(chunk)

        if total > limit do
          {:error, :too_large, c}
        else
          {:ok, IO.iodata_to_binary(Enum.reverse([chunk | acc])), c}
        end

      {:more, chunk, c} ->
        total = size + byte_size(chunk)

        if total > limit do
          {:error, :too_large, c}
        else
          read_all(c, limit, [chunk | acc], total)
        end

      {:error, reason} ->
        {:error, reason, conn}
    end
  end

  defp form(conn, body) do
    pairs = URI.query_decoder(body) |> Enum.take(101)

    if length(pairs) > 100 or Enum.any?(pairs, fn {_, v} -> byte_size(v) > 1_048_576 end) do
      refuse(conn, 413)
    else
      put_body(conn, Map.new(pairs, fn {k, v} -> {k, decode_field(v)} end))
    end
  end

  defp decode_field(v) do
    case Jason.decode(v) do
      {:ok, value} -> value
      _ -> v
    end
  end

  def put_body(conn, data) do
    conn = fetch_query_params(conn)
    %{conn | body_params: data, params: Map.merge(conn.params, data)}
  end

  def refuse(conn, 413), do: error(conn, 413, "payloadTooLarge", "The request is too large.")
  def refuse(conn, status), do: error(conn, status, "badRequest", "Bad request.")

  def error(conn, status, key, message) do
    conn
    |> put_status(status)
    |> Phoenix.Controller.json(%{error: message, errorKey: "middleware.error." <> key})
    |> halt()
  end
end
