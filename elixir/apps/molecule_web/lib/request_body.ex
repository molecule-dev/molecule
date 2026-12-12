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
  defp bytes(n) when is_integer(n), do: n

  defp bytes(s) do
    [n, unit] =
      Regex.run(~r/^(\d+(?:\.\d+)?)\s*(kb|mb|b|)$/i, String.trim(s), capture: :all_but_first)

    {value, _} = Float.parse(n)
    floor(value * Map.get(%{"kb" => 1024, "mb" => 1_048_576}, String.downcase(unit), 1))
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
        read(conn, bytes(opts["limit"] || 102_400), fn c, body ->
          c = if opts["raw"] && body != "", do: put_private(c, :raw_body, body), else: c

          case Jason.decode(body) do
            _ when body == "" ->
              put_body(c, %{})

            {:ok, map} when is_map(map) ->
              put_body(c, map)

            {:ok, data} when is_list(data) ->
              put_body(c, %{"_json" => data})

            {:ok, data} ->
              if opts["strict"] == false,
                do: put_body(c, %{"_json" => data}),
                else: refuse(c, 400)

            _ ->
              refuse(c, 400)
          end
        end)
    end
  end

  defp read(conn, limit, handler) do
    case read_body(conn, length: limit + 1) do
      {:ok, data, c} when byte_size(data) <= limit -> handler.(c, data)
      {:error, _} -> refuse(conn, 400)
      {_, _, c} -> refuse(c, 413)
    end
  end

  defp form(conn, body) do
    pairs = URI.query_decoder(body) |> Enum.take(101)

    if length(pairs) > 100 or Enum.any?(pairs, fn {_, v} -> byte_size(v) >= 1_048_576 end) do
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
