defmodule Molecule.Middleware.Request do
  @moduledoc false
  def observe(conn, opts, emit) do
    if conn.request_path in Keyword.get(opts, :exclude_paths, ["/health"]) do
      conn
    else
      now = Keyword.get(opts, :clock, fn -> System.monotonic_time(:millisecond) end)
      start = now.()

      Plug.Conn.register_before_send(conn, fn response ->
        emit.(response, %{
          method: conn.method,
          path: conn.request_path,
          status: response.status || 0,
          duration_ms: now.() - start
        })

        response
      end)
    end
  end
end

defmodule Molecule.Middleware.Analytics do
  @behaviour Plug
  alias Molecule.Bond
  @impl true
  def init(opts), do: opts
  @impl true
  def call(conn, opts) do
    Molecule.Middleware.Request.observe(conn, opts, fn _, props ->
      Task.Supervisor.start_child(Molecule.Analytics.Tasks, fn ->
        try do
          case Bond.get_analytics().track.(%{name: "api.request", properties: props}) do
            {:error, e} -> failure(e, props)
            _ -> :ok
          end
        rescue
          e -> failure(e, props)
        end
      end)
    end)
  end

  defp failure(e, props),
    do:
      Bond.get_logger().debug.([
        "api.request analytics track failed",
        %{method: props.method, path: props.path, error: e}
      ])
end

defmodule Molecule.Middleware.RequestLogging do
  @behaviour Plug
  @impl true
  def init(opts), do: opts
  @impl true
  def call(conn, opts) do
    Molecule.Middleware.Request.observe(conn, opts, fn response, props ->
      record =
        props
        |> Map.put(:event, "http.request")
        |> Map.merge(opts[:base_fields] || %{})
        |> Map.merge(resolve(opts[:resolve_fields], conn, response))

      level =
        cond do
          props.status >= 500 -> :error
          props.status >= 400 -> :warn
          true -> :info
        end

      apply(Molecule.Logger, level, [["http.request", record]])
    end)
  end

  defp resolve(nil, _, _), do: %{}

  defp resolve(callback, conn, response) do
    case callback.(conn, response) do
      fields when is_map(fields) -> fields
      _ -> %{}
    end
  rescue
    _ -> %{}
  end
end

defmodule Molecule.Middleware.Validation do
  @moduledoc "Plug request validation. Custom schema functions return {:ok, parsed} or {:error, issues}."
  @behaviour Plug
  import Plug.Conn

  @uuid ~r/\A(?:[\da-fA-F]{8}-[\da-fA-F]{4}-[1-8][\da-fA-F]{3}-[89abAB][\da-fA-F]{3}-[\da-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)\z/
  @impl true
  def init(opts), do: opts
  @impl true
  def call(conn, opts) do
    conn = if opts[:query], do: fetch_query_params(conn), else: conn

    Enum.reduce_while(
      [body: :body_params, params: :path_params, query: :query_params],
      conn,
      fn {name, key}, acc ->
        if schema = opts[name] do
          case parse(schema, Map.fetch!(acc, key)) do
            {:ok, parsed} ->
              updated = Map.put(acc, key, parsed)

              params =
                Enum.reduce(
                  [updated.query_params, updated.body_params, updated.path_params],
                  %{},
                  fn
                    %Plug.Conn.Unfetched{}, all -> all
                    fields, all when is_map(fields) -> Map.merge(all, fields)
                    _, all -> all
                  end
                )

              {:cont, %{updated | params: params}}

            {:error, errors} ->
              body =
                if opts[:error_body],
                  do: opts[:error_body].(errors),
                  else: error("Validation failed", errors)

              {:halt,
               acc
               |> put_resp_content_type("application/json")
               |> send_resp(opts[:status] || 400, Jason.encode!(body))
               |> halt()}
          end
        else
          {:cont, acc}
        end
      end
    )
  end

  def success(data), do: %{data: data}

  def error(message, issues \\ nil),
    do: if(issues, do: %{error: message, errors: issues}, else: %{error: message})

  def paginated(data, total, page, size),
    do: %{
      data: data,
      pagination: %{
        page: page,
        perPage: size,
        total: total,
        totalPages: ceil(total / size),
        hasMore: page * size < total
      }
    }

  def parse(fun, value) when is_function(fun, 1), do: fun.(value)
  def parse(_, value) when not is_map(value), do: {:error, [invalid("", "object", kind(value))]}

  def parse(:id, value) do
    case value["id"] do
      id when is_binary(id) ->
        if Regex.match?(@uuid, id),
          do: {:ok, %{"id" => id}},
          else: {:error, [issue("id", "invalid_format", "Invalid UUID")]}

      _ ->
        {:error, [invalid("id", "string", kind(Map.get(value, "id", :undefined)))]}
    end
  end

  def parse(schema, value) when schema in [:pagination, :search] do
    fields = ~w(page perPage sort order) ++ if(schema == :search, do: ["q"], else: [])

    {data, errors} =
      Enum.reduce(fields, {%{}, []}, fn field, {out, acc} ->
        case field(field, Map.get(value, field, :undefined)) do
          :skip -> {out, acc}
          {:ok, v} -> {Map.put(out, field, v), acc}
          {:error, issues} -> {out, acc ++ issues}
        end
      end)

    if errors == [], do: {:ok, data}, else: {:error, errors}
  end

  defp field("order", :undefined), do: {:ok, "desc"}
  defp field("order", order) when order in ["asc", "desc"], do: {:ok, order}

  defp field("order", _),
    do:
      {:error,
       [issue("order", "invalid_value", "Invalid option: expected one of \"asc\"|\"desc\"")]}

  defp field("page", :undefined), do: {:ok, 1}
  defp field("perPage", :undefined), do: {:ok, 20}

  defp field(key, v) when key in ["page", "perPage"] do
    case number(v) do
      n when is_binary(n) ->
        {:error, [invalid(key, "number", n)]}

      n when trunc(n) != n ->
        {:error, [invalid(key, "int", "number")]}

      n ->
        errors =
          for {true, code, msg} <- [
                {n > 9_007_199_254_740_991, "too_big",
                 "Too big: expected int to be <=9007199254740991"},
                {n < -9_007_199_254_740_991, "too_small",
                 "Too small: expected int to be >=-9007199254740991"},
                {n <= 0, "too_small", "Too small: expected number to be >0"},
                {key == "perPage" and n > 100, "too_big", "Too big: expected number to be <=100"}
              ],
              do: issue(key, code, msg)

        if errors == [], do: {:ok, trunc(n)}, else: {:error, errors}
    end
  end

  defp field(_, :undefined), do: :skip
  defp field(_, v) when is_binary(v), do: {:ok, v}
  defp field(key, v), do: {:error, [invalid(key, "string", kind(v))]}
  defp number(v) when is_number(v), do: v
  defp number(v) when v in [nil, false, []], do: 0
  defp number(true), do: 1
  defp number([v]) when not is_boolean(v), do: number(v)

  defp number(v) when is_binary(v) do
    case String.trim(v) do
      "" ->
        0

      s when s in ["Infinity", "+Infinity"] ->
        "Infinity"

      "-Infinity" ->
        "-Infinity"

      <<"0", base, rest::binary>> when base in ~c"xXbBoO" ->
        radix =
          cond do
            base in ~c"xX" -> 16
            base in ~c"bB" -> 2
            true -> 8
          end

        case if(String.starts_with?(rest, ["+", "-"]),
               do: :error,
               else: Integer.parse(rest, radix)
             ) do
          {n, ""} -> n
          _ -> "NaN"
        end

      s ->
        if Regex.match?(~r/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/, s) do
          s = Regex.replace(~r/^([+-]?)\./, s, "\\g{1}0.")
          s = Regex.replace(~r/\.(?=$|[eE])/, s, ".0")

          case Float.parse(s) do
            {n, ""} -> n
            _ -> if String.starts_with?(s, "-"), do: "-Infinity", else: "Infinity"
          end
        else
          "NaN"
        end
    end
  end

  defp number(_), do: "NaN"

  defp invalid(key, type, received),
    do: issue(key, "invalid_type", "Invalid input: expected #{type}, received #{received}")

  defp issue(field, code, message), do: %{field: field, code: code, message: message}
  defp kind(nil), do: "null"
  defp kind(:undefined), do: "undefined"
  defp kind(v) when is_number(v), do: "number"
  defp kind(v) when is_boolean(v), do: "boolean"
  defp kind(v) when is_binary(v), do: "string"
  defp kind(v) when is_list(v), do: "array"
  defp kind(_), do: "object"
end
