defmodule Molecule.Resource do
  @moduledoc """
  Store-backed request handlers. A resource specifies :name, :table_name and a
  :schema function returning {:ok, permitted_fields} or {:error, issues}.
  The caller is responsible for authorization before invoking these handlers.
  """
  alias Molecule.{Database, Validation}
  @dates ~w(createdAt updatedAt)
  defp response(code, body), do: %{statusCode: code, body: body}

  defp error(code, key, message),
    do: response(code, %{errorKey: "resource.error." <> key, error: message})

  defp missing, do: error(404, "notFound", "Not found.")
  defp success(props), do: response(200, %{props: props})

  defp failed(resource, action, status \\ 400),
    do:
      error(
        status,
        "unableTo" <> String.capitalize(action),
        "Unable to #{action} #{resource.name}."
      )

  def create(resource, input), do: write(resource, input, "create")
  def update(resource, input), do: write(resource, input, "update")

  defp write(resource, input, action) do
    now = DateTime.to_iso8601(DateTime.utc_now(:millisecond))

    metadata =
      if action == "create" do
        id = if input["id"] in [nil, ""], do: Ecto.UUID.generate(), else: input["id"]
        %{"id" => id, "createdAt" => now, "updatedAt" => now}
      else
        %{"updatedAt" => now}
      end

    props =
      Validation.get_valid_props(%{
        name: resource.name,
        schema: resource.schema,
        props: Map.merge(input["props"] || %{}, metadata)
      })

    persist(resource, action, input["id"], Map.merge(props, metadata))
  rescue
    e -> error(400, "unknownError", "Error: " <> Exception.message(e))
  end

  defp persist(resource, action, id, props) do
    result =
      case action do
        "create" -> Database.create(resource.table_name, props)
        "update" -> Database.update_by_id(resource.table_name, id, props)
      end

    if result.affected > 0,
      do: response(if(action == "create", do: 201, else: 200), %{props: props}),
      else: failed(resource, action)
  rescue
    e -> failed(resource, action, Map.get(e, :statusCode) || 400)
  end

  def read(resource, %{"id" => id} = input) do
    props =
      case input["props"] do
        %{"id" => ^id} = cached -> cached
        _ -> Database.find_by_id(resource.table_name, id)
      end

    if match?(%{"id" => ^id}, props), do: success(props), else: missing()
  rescue
    _ -> missing()
  end

  def del(resource, %{"id" => id}) do
    case Database.delete_by_id(resource.table_name, id) do
      %{affected: n} when is_integer(n) and n > 0 -> success(%{"id" => id})
      _ -> missing()
    end
  rescue
    e -> failed(resource, "delete", Map.get(e, :statusCode) || 400)
  end

  def query(resource, %{"query" => q}) when is_map(q) do
    limit = number(Map.get(q, "limit", 100))
    order = Map.get(q, "orderBy", "updatedAt")
    direction = Map.get(q, "orderDirection", "desc")

    issues =
      List.flatten([
        bounds(limit),
        option("orderBy", order, @dates),
        option("orderDirection", direction, ~w(asc desc)),
        dates(q, "before"),
        dates(q, "after")
      ])

    if issues == [] do
      where =
        for {key, op} <- [{"before", "<"}, {"after", ">"}],
            field <- @dates,
            v = get_in(q, [key, field]),
            v != "",
            do: %{"field" => field, "operator" => op, "value" => v}

      rows =
        Database.find_many(resource.table_name, %{
          "where" => where,
          "orderBy" => [%{"field" => order, "direction" => direction}],
          "limit" => limit
        })

      if is_list(rows), do: response(200, rows), else: bad_request()
    else
      error(400, "badRequest", Enum.join(issues, ", "))
    end
  rescue
    _ -> bad_request()
  end

  defp bad_request, do: error(400, "badRequest", "Bad request.")
  defp number(n) when is_number(n), do: n
  defp number(true), do: 1
  defp number(v) when v in [false, nil], do: 0

  defp number(v) when is_binary(v) do
    case String.trim(v) do
      "" ->
        0

      text ->
        case Float.parse(text) do
          {n, ""} when trunc(n) == n -> trunc(n)
          {n, ""} -> n
          _ -> :nan
        end
    end
  end

  defp number(_), do: :nan
  defp bounds(:nan), do: "Query.limit: Invalid input: expected number, received NaN"
  defp bounds(n) when n < 1, do: "Query.limit: Too small: expected number to be >=1"
  defp bounds(n) when n > 10000, do: "Query.limit: Too big: expected number to be <=10000"
  defp bounds(_), do: []

  defp option(key, v, values) do
    if v in values,
      do: [],
      else:
        "Query.#{key}: Invalid option: expected one of " <> Enum.map_join(values, "|", &inspect/1)
  end

  defp dates(q, k) do
    case Map.fetch(q, k) do
      :error ->
        []

      {:ok, m} when is_map(m) ->
        for f <- @dates,
            Map.has_key?(m, f),
            not is_binary(m[f]),
            do: "Query.#{k}.#{f}: Invalid input: expected string, received #{type(m[f])}"

      {:ok, v} ->
        "Query.#{k}: Invalid input: expected object, received #{type(v)}"
    end
  end

  defp type(nil), do: "null"
  defp type(v) when is_binary(v), do: "string"
  defp type(v) when is_boolean(v), do: "boolean"
  defp type(v) when is_number(v), do: "number"
  defp type(v) when is_map(v), do: "object"
  defp type(v) when is_list(v), do: "array"

  def get_user_id(%{"userId" => id}) when is_binary(id) and id != "", do: id
  def get_user_id(_), do: nil

  def get_param_id(params, key \\ "id") do
    case params[key] do
      v when is_list(v) -> List.first(v)
      v -> v
    end
  end

  def query_string(v) when is_binary(v) do
    case String.trim(v) do
      "" -> nil
      text -> text
    end
  end

  def query_string(_), do: nil
  def query_limit(value, maximum \\ 100), do: parse_integer(value, &min(max(&1, 1), maximum))
  def query_offset(value), do: parse_integer(value, &max(&1, 0))

  defp parse_integer(value, fun) when is_number(value) or is_binary(value) do
    case Integer.parse(String.trim_leading(to_string(value))) do
      {n, _} -> fun.(n)
      :error -> nil
    end
  end

  defp parse_integer([first | _], fun), do: parse_integer(first, fun)
  defp parse_integer(_, _), do: nil
end

defmodule Molecule.Resource.Route do
  @moduledoc "Plug adapter for Molecule resource handlers and authenticated routes."
  import Plug.Conn
  alias Molecule.{Resource, RateLimit}
  @behaviour Plug
  @impl true
  def init(opts), do: opts
  @impl true
  def call(conn, opts) do
    request = %{params: conn.path_params, body: conn.body_params, query: conn.query_params}

    case adapt_handler(opts[:handler], request, conn, opts) do
      nil -> conn
      response -> reply(conn, response)
    end
  rescue
    _ ->
      case opts[:on_error] do
        nil -> send_error(conn, 500, "resource.error.unknownError", "Unknown error.")
        handler -> handler.(conn, "Unknown error.")
      end
  end

  def adapt_handler(handler, req, conn, opts) do
    overrides = if opts[:map_request], do: opts[:map_request].(req, conn)

    {request, result} =
      case overrides do
        %{response: early} when is_map(early) ->
          {req, early}

        _ ->
          request = Map.merge(req, overrides || %{})
          {request, handler.(request, conn)}
      end

    if result && opts[:map_response],
      do: opts[:map_response].(result, request, conn),
      else: result
  end

  def reply(conn, response) do
    conn =
      Enum.reduce(response[:headers] || %{}, conn, fn {name, value}, c ->
        put_resp_header(c, String.downcase(name), to_string(value))
      end)

    {conn, body} =
      case response.body do
        data when is_binary(data) ->
          {conn, data}

        nil ->
          {conn, ""}

        data ->
          {if(get_resp_header(conn, "content-type") == [],
             do: put_resp_content_type(conn, "application/json"),
             else: conn
           ), Jason.encode!(data)}
      end

    conn |> send_resp(response.statusCode, body) |> halt()
  end

  def send_error(conn, code, key, message),
    do: reply(conn, %{statusCode: code, body: %{error: message, errorKey: key}})

  def send_forbidden(conn, key \\ "resource.error.forbidden", message \\ "Forbidden."),
    do: send_error(conn, 403, key, message)

  def send_not_found(conn, key \\ "resource.error.notFound", message \\ "Not found."),
    do: send_error(conn, 404, key, message)

  def send_unauthorized(conn),
    do: send_error(conn, 401, "resource.error.unauthorized", "Unauthorized.")

  def send_validation_error(conn, key, issues) do
    message =
      Enum.map_join(issues, ", ", fn issue ->
        Enum.join(issue.path, ".") <> ": " <> issue.message
      end)

    send_error(conn, 400, key, message)
  end

  def respond_error(conn, %{statusCode: status, errorKey: key} = error, fallback)
      when is_integer(status) and is_binary(key) do
    send_error(
      conn,
      status,
      key,
      if(is_binary(error[:message]), do: error.message, else: fallback.message)
    )
  end

  def respond_error(conn, _, fallback),
    do: send_error(conn, fallback.status, fallback.errorKey, fallback.message)

  def authenticate(conn) do
    if Resource.get_user_id(conn.assigns[:session]), do: conn, else: send_unauthorized(conn)
  end

  def require_user(conn) do
    case Resource.get_user_id(conn.assigns[:session]) do
      nil -> {:error, reply(conn, %{statusCode: 401, body: %{error: "Unauthorized."}})}
      id -> {:ok, id}
    end
  end

  def rate_limit(conn, scope, actor \\ nil, limits \\ []) do
    ip = if conn.remote_ip, do: to_string(:inet.ntoa(conn.remote_ip)), else: "unknown"
    client = if actor in [nil, ""], do: "ip:" <> ip, else: "actor:" <> actor

    case consume("resource:" <> scope <> ":" <> client, limits) do
      nil ->
        conn

      result ->
        reset = ceil(DateTime.to_unix(result.resetAt, :millisecond) / 1000)

        conn =
          conn
          |> put_resp_header("ratelimit-limit", to_string(result.total))
          |> put_resp_header("ratelimit-remaining", to_string(result.remaining))
          |> put_resp_header("ratelimit-reset", to_string(reset))

        if result.allowed do
          conn
        else
          conn
          |> put_resp_header("retry-after", to_string(result[:retryAfter] || 1))
          |> send_error(
            429,
            "rateLimit.error.tooManyRequests",
            "Too many requests. Please try again later."
          )
        end
    end
  end

  defp consume(key, limits) do
    if RateLimit.has_provider?(),
      do:
        RateLimit.consume(
          key,
          Keyword.get(limits, :cost, 1),
          Keyword.take(limits, [:window_ms, :max])
        )
  rescue
    _ -> nil
  catch
    :exit, _ -> nil
  end
end

defmodule Molecule.Resource.Schema do
  @moduledoc "Ordered resource fields. Parsers return validated data with extra keys removed."
  def base_props, do: [{"id", :uuid}, {"createdAt", :datetime}, {"updatedAt", :datetime}]
  def partial(fields), do: Enum.map(fields, fn {name, type} -> {name, {:optional, type}} end)
  def pick(fields, keys), do: for(key <- keys, {^key, type} <- fields, do: {key, type})
  def parser(fields), do: fn data -> parse(fields, data) end
  def safe_parse(fields, data), do: Molecule.Validation.safe_parse(parser(fields), data)

  def validate(fields, data) do
    case parse(fields, data) do
      {:ok, result} ->
        result

      {:error, issues} ->
        raise ArgumentError,
              "Validation failed: " <>
                Enum.map_join(issues, ", ", fn i ->
                  Enum.join(i.path, ".") <> ": " <> i.message
                end)
    end
  end

  def resource, do: [{"name", :string}, {"tableName", :string}, {"schema", :any}]
  def response(fields), do: [{"statusCode", :number}, {"body", {:response, fields}}]

  def parse(fields, data) when is_map(data) do
    {map, issues} =
      Enum.reduce(fields, {%{}, []}, fn {key, type}, {map, issues} ->
        case check(type, Map.get(data, key, :undefined)) do
          {:ok, :undefined} ->
            {map, issues}

          {:ok, v} ->
            {Map.put(map, key, v), issues}

          {:error, messages} ->
            {map,
             Enum.reduce(List.wrap(messages), issues, fn m, acc ->
               [%{path: [key], message: m} | acc]
             end)}
        end
      end)

    if issues == [], do: {:ok, map}, else: {:error, Enum.reverse(issues)}
  end

  def parse(_, v), do: {:error, [%{path: [], message: invalid("object", v)}]}
  defp check({:trim, type}, v) when is_binary(v), do: check(type, String.trim(v))
  defp check({:optional, _}, :undefined), do: {:ok, :undefined}
  defp check({:optional, type}, v), do: check(type, v)
  defp check(:any, :undefined), do: {:error, invalid("nonoptional", :undefined)}
  defp check(:any, v), do: {:ok, v}
  defp check(:number, v) when is_number(v), do: {:ok, v}
  defp check(:boolean, v) when is_boolean(v), do: {:ok, v}
  defp check(:string, v) when is_binary(v), do: {:ok, v}

  defp check({:string, min, max}, v) when is_binary(v) do
    length = length(String.to_charlist(v))

    cond do
      length < min -> {:error, "Too small: expected string to have >=#{min} characters"}
      length > max -> {:error, "Too big: expected string to have <=#{max} characters"}
      true -> {:ok, v}
    end
  end

  defp check(:datetime, v) when is_binary(v) do
    if Regex.match?(~r/\A\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z\z/, v) and
         match?({:ok, _}, Date.from_iso8601(String.slice(v, 0, 10))) and
         match?(
           {:ok, _},
           Time.from_iso8601(
             if(byte_size(v) == 17,
               do: String.slice(v, 11, 5) <> ":00",
               else: String.slice(v, 11..-2//1)
             )
           )
         ),
       do: {:ok, v},
       else: {:error, "Invalid ISO datetime"}
  end

  defp check(:uuid, v) when is_binary(v) do
    if Regex.match?(
         ~r/\A(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)\z/i,
         v
       ),
       do: {:ok, v},
       else: {:error, "Invalid UUID"}
  end

  defp check({:response, fields}, v) when is_list(v) do
    results = Enum.map(v, &parse(fields, &1))

    if Enum.all?(results, &match?({:ok, _}, &1)),
      do: {:ok, Enum.map(results, &elem(&1, 1))},
      else: {:error, "Invalid input"}
  end

  defp check({:response, fields}, v) do
    case parse(partial([{"props", {:object, fields}}, {"error", :string}]), v) do
      {:ok, result} -> {:ok, result}
      _ -> {:error, "Invalid input"}
    end
  end

  defp check({:object, fields}, v) do
    case parse(fields, v) do
      {:ok, result} -> {:ok, result}
      _ -> {:error, "Invalid input"}
    end
  end

  defp check({:integer, min, max}, v) do
    cond do
      not is_number(v) -> {:error, invalid("number", v)}
      trunc(v) != v -> {:error, "Invalid input: expected int, received number"}
      v < min -> {:error, "Too small: expected number to be >=#{min}"}
      v > max -> {:error, "Too big: expected number to be <=#{max}"}
      true -> {:ok, trunc(v)}
    end
  end

  defp check({:enum, values}, v) do
    if v in values,
      do: {:ok, v},
      else: {:error, "Invalid option: expected one of " <> Enum.map_join(values, "|", &inspect/1)}
  end

  defp check({:pattern, size, pattern}, v) when is_binary(v) do
    count = length(String.to_charlist(v))

    errors =
      cond do
        count < size -> ["Too small: expected string to have exactly #{size} characters"]
        count > size -> ["Too big: expected string to have exactly #{size} characters"]
        true -> []
      end

    errors =
      if Regex.match?(pattern, v),
        do: errors,
        else: errors ++ ["Invalid string: must match pattern /#{Regex.source(pattern)}/"]

    if errors == [], do: {:ok, v}, else: {:error, errors}
  end

  defp check(type, v),
    do: {:error, invalid(if(type in [:number, :boolean], do: to_string(type), else: "string"), v)}

  defp invalid(name, v) do
    type =
      cond do
        v == :undefined -> "undefined"
        is_nil(v) -> "null"
        is_binary(v) -> "string"
        is_boolean(v) -> "boolean"
        is_number(v) -> "number"
        is_map(v) -> "object"
        is_list(v) -> "array"
      end

    "Invalid input: expected #{name}, received #{type}"
  end
end

defmodule Molecule.Resource.Page do
  @moduledoc "Offset pagination shared by social resource handlers."
  alias Molecule.Database, as: DB

  def options(q) do
    Map.merge(q, %{
      "limit" => min(500, max(1, integer(q["limit"], 20))),
      "offset" => integer(q["offset"], 0)
    })
  end

  defp integer(v, fallback) when is_binary(v) do
    case Integer.parse(String.trim_leading(v)) do
      {n, _} when n != 0 -> n
      _ -> fallback
    end
  end

  defp integer(_, fallback), do: fallback

  def fetch(table, where, opts, field \\ "createdAt", direction \\ "desc") do
    limit = opts["limit"] || 20
    offset = opts["offset"] || 0

    data =
      DB.find_many(table, %{
        "where" => where,
        "orderBy" => [%{"field" => field, "direction" => direction}],
        "limit" => limit,
        "offset" => offset
      })

    %{data: data, total: DB.count(table, where), limit: limit, offset: offset}
  end
end
