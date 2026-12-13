defmodule MoleculeWeb.Hono do
  @moduledoc "Plug adapters for the Hono CORS, body and cookie contracts."
  import Plug.Conn
  alias MoleculeWeb.{RequestBody, Cors, CookieParser}

  def cors(opts \\ nil) do
    opts = opts || Cors.defaults(%{})

    if opts["credentials"] && Map.get(opts, "origin", true) in [true, "*"],
      do: raise(ArgumentError, "Credentialed CORS requires an explicit origin allowlist.")

    Cors.factory(opts)
  end

  def cookies(secret \\ nil, opts \\ []) do
    if secret == [] or Enum.any?(List.wrap(secret), &(&1 in [nil, ""])),
      do: raise(ArgumentError, "Cookie signing secrets must be nonempty.")

    CookieParser.Signed.factory(secret, Keyword.put(opts, :quoted, true))
  end

  defp bytes(limit) do
    valid = Regex.run(~r/^([\d.]+)\s*(b|kb|mb|gb)?$/i, to_string(limit), capture: :all_but_first)

    with [number | units] <- valid,
         {n, ""} <- Float.parse(String.replace_prefix(number, ".", "0.")),
         factor =
           Map.get(
             %{"kb" => 1024, "mb" => 1_048_576, "gb" => 1_073_741_824},
             String.downcase(List.first(units) || ""),
             1
           ),
         size when size in 1..9_007_199_254_740_991 <- floor(n * factor) do
      size
    else
      _ -> raise ArgumentError, "Invalid request body limit."
    end
  end

  defp accepts(type, offered) do
    offered = String.downcase(offered)

    case {String.split(type, "/"), String.split(offered, "/")} do
      {[a, b], [x, y]} when x == "*" or x == a ->
        y in ["*", b] or
          (String.starts_with?(y, "*+") and String.ends_with?(b, String.trim_leading(y, "*")))

      _ ->
        type == offered
    end
  end

  def body(opts \\ nil) do
    forms = is_nil(opts)
    limit = bytes(opts["limit"] || if(forms, do: "2mb", else: "100kb"))
    types = List.wrap(opts["type"] || "application/json")

    fn conn ->
      type =
        conn
        |> RequestBody.content_type()
        |> String.split(";", parts: 2)
        |> hd()
        |> String.trim()
        |> String.downcase()

      form = forms and type == "application/x-www-form-urlencoded"

      cond do
        !match?(%Plug.Conn.Unfetched{}, conn.body_params) ->
          conn

        !form and !Enum.any?(types, &accepts(type, &1)) ->
          RequestBody.put_body(conn, %{})

        true ->
          length = List.first(get_req_header(conn, "content-length"), "0")

          case {Integer.parse(length), limit} do
            {{n, ""}, max} when n > max ->
              invalid(conn, form, 413)

            _ ->
              case read_body(conn, length: limit + 1) do
                {:ok, raw, c} when byte_size(raw) <= limit ->
                  raw = String.replace_prefix(raw, "\uFEFF", "")
                  if form, do: parse_form(c, raw), else: parse_json(c, raw, forms, opts)

                {:error, _} ->
                  invalid(conn, form, 400)

                {_, _, c} ->
                  invalid(c, form, 413)
              end
          end
      end
    end
  end

  defp invalid(c, true, status), do: RequestBody.refuse(c, status)

  defp invalid(c, false, _),
    do: c |> put_private(:parser_error, "Invalid JSON request body.") |> RequestBody.refuse(400)

  defp parse_form(c, s) do
    pairs = URI.query_decoder(s) |> Enum.take(101)

    if length(pairs) > 100 or Enum.any?(pairs, fn {_, v} -> byte_size(v) > 1_048_576 end) do
      invalid(c, true, 413)
    else
      RequestBody.put_body(
        c,
        Map.new(pairs, fn {k, v} ->
          case Jason.decode(v) do
            {:ok, data} -> {k, data}
            _ -> {k, v}
          end
        end)
      )
    end
  end

  defp parse_json(c, "", _, _), do: RequestBody.put_body(c, %{})

  defp parse_json(c, s, forms, opts) do
    c = if forms, do: put_private(c, :raw_body, s), else: c

    case Jason.decode(s) do
      {:ok, m} when is_map(m) ->
        RequestBody.put_body(c, m)

      {:ok, v} ->
        if is_list(v) or opts["strict"] == false,
          do: RequestBody.put_body(c, %{"_json" => v}),
          else: invalid(c, false, 400)

      _ ->
        invalid(c, false, 400)
    end
  end
end
