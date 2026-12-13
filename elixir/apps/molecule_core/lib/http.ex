defmodule Molecule.HTTP do
  @moduledoc "HTTP client dispatch through the http-client bond, with native defaults."
  @callback request(term(), String.t(), map()) :: map()
  defmodule Error do
    defexception [:message, :request, :response, :code, :isTimeout, :isAborted]
  end

  def set_client(client), do: Molecule.Bond.bond("http-client", client)
  def has_client?, do: Molecule.Bond.bonded?("http-client")
  def get_client, do: Molecule.Bond.get("http-client") || {Molecule.HTTP.Client, :default}

  def request(url, opts \\ %{}) do
    {mod, config} = get_client()
    mod.request(config, url, Map.new(opts, fn {k, v} -> {to_string(k), v} end))
  end

  for verb <- [:get, :delete] do
    def unquote(verb)(url, opts \\ %{}),
      do: request(url, Map.put(Map.new(opts), :method, unquote(String.upcase(to_string(verb)))))
  end

  for verb <- [:post, :put, :patch] do
    def unquote(verb)(url, body \\ nil, opts \\ %{}) do
      options = Map.put(Map.new(opts), :method, unquote(String.upcase(to_string(verb))))
      request(url, if(is_nil(body), do: options, else: Map.put(options, :body, body)))
    end
  end
end

defmodule Molecule.HTTP.Client do
  @behaviour Molecule.HTTP
  alias Molecule.HTTP.Error

  @methods %{
    "GET" => :get,
    "HEAD" => :head,
    "PATCH" => :patch,
    "PUT" => :put,
    "OPTIONS" => :options,
    "POST" => :post,
    "DELETE" => :delete
  }

  defp encode(v, :default),
    do: URI.encode(to_string(v), fn c -> URI.char_unreserved?(c) or c in ~c"!'()*" end)

  defp encode(v, :fetch),
    do:
      URI.encode_www_form(to_string(v))
      |> String.replace("~", "%7E")
      |> String.replace("%2A", "*")

  defp encode(v, :axios),
    do:
      encode(v, :default)
      |> String.replace("%20", "+")
      |> String.replace("%3A", ":")
      |> String.replace("%24", "$")
      |> String.replace("%2C", ",")

  defp build_url(mode, url, opts) do
    base = opts["baseURL"] || ""

    combined =
      if mode == :axios and base != "" do
        if URI.parse(url).host,
          do: url,
          else: String.trim_trailing(base, "/") <> "/" <> String.trim_leading(url, "/")
      else
        base <> url
      end

    query =
      Enum.map_join(opts["params"] || %{}, "&", fn {k, v} ->
        encode(k, mode) <> "=" <> encode(v, mode)
      end)

    if query == "",
      do: combined,
      else: combined <> if(String.contains?(combined, "?"), do: "&", else: "?") <> query
  end

  defp payload(mode, opts) do
    body = opts["body"]
    headers = Map.new(opts["headers"] || %{}, fn {k, v} -> {String.downcase(to_string(k)), v} end)

    {data, type} =
      cond do
        is_binary(body) ->
          {body,
           if(mode == :axios,
             do: "application/x-www-form-urlencoded",
             else: "text/plain;charset=UTF-8"
           )}

        is_map(body) or is_list(body) or (mode == :fetch and Map.has_key?(opts, "body")) ->
          {Jason.encode!(body), "application/json"}

        true ->
          {nil, nil}
      end

    type = if mode == :fetch, do: "application/json", else: type
    {data, if(type, do: Map.put_new(headers, "content-type", type), else: headers)}
  end

  defp decode(_, body, "text"), do: body

  defp decode(mode, body, type) when mode != :default and type in ["arraybuffer", "blob"],
    do: body

  defp decode(:fetch, "", _), do: nil
  defp decode(:fetch, body, _), do: Jason.decode!(body)

  defp decode(mode, body, _) do
    case Jason.decode(body) do
      {:ok, data} -> data
      _ when mode == :axios -> body
      _ -> nil
    end
  end

  @impl true
  def request(mode, url, opts), do: execute(mode, url, opts, opts)

  def execute(mode, url, opts, original) do
    full = build_url(mode, url, opts)

    info =
      case mode do
        :default -> %{"url" => full}
        :fetch -> Map.put(original, "url", full)
        :axios -> Map.put(original, "url", url)
      end

    {body, headers} = payload(mode, opts)
    method = Map.fetch!(@methods, opts["method"] || "GET")

    if mode != :axios and method in [:get, :head] and body != nil,
      do: raise(Error, message: "Request with GET/HEAD method cannot have body.")

    args = [
      url: full,
      headers: headers,
      method: method,
      body: body,
      retry: false,
      redirect: opts["redirect"] not in ["manual", "error"],
      decode_body: false
    ]

    timeout = opts["timeout"] || 0

    case perform(args, timeout, opts["signal"]) do
      {:ok, r} ->
        if opts["redirect"] == "error" and mode != :axios and
             r.status in [301, 302, 303, 307, 308],
           do: raise(Error, message: "fetch failed")

        result = %{
          status: r.status,
          statusText: Plug.Conn.Status.reason_phrase(r.status),
          headers: Map.new(r.headers, fn {k, v} -> {k, Enum.join(v, ", ")} end),
          data: decode(mode, r.body, opts["responseType"]),
          request: info
        }

        if r.status not in 200..299 do
          if mode == :axios do
            code =
              cond do
                r.status >= 500 -> "ERR_BAD_RESPONSE"
                r.status >= 400 -> "ERR_BAD_REQUEST"
                true -> "ERR_BAD_RESPONSE"
              end

            raise Error,
              message: "Request failed with status code #{r.status}",
              request: info,
              response: result,
              code: code,
              isAborted: false,
              isTimeout: false
          end

          raise Error,
            message: "HTTP #{r.status}: #{result.statusText}",
            request: info,
            response: result
        end

        result

      {:error, :timeout} ->
        abort(mode, info, timeout)

      {:error, :cancel} ->
        abort(mode, info, 0)

      {:error, e} ->
        raise Error, message: Exception.message(e), request: info
    end
  end

  defp abort(:axios, info, 0),
    do:
      raise(Error,
        message: "canceled",
        request: info,
        isTimeout: false,
        isAborted: true,
        code: "ERR_CANCELED"
      )

  defp abort(:axios, info, t),
    do:
      raise(Error,
        message: "timeout of #{t}ms exceeded",
        request: info,
        isTimeout: true,
        isAborted: false,
        code: "ECONNABORTED"
      )

  defp abort(:default, info, t) when t > 0,
    do: raise(Error, message: "Request timed out after #{t}ms", request: info, isTimeout: true)

  defp abort(_, _, _), do: raise(Error, message: "This operation was aborted", code: 20)

  defp perform(args, timeout, signal) do
    if timeout > 0 or is_reference(signal) do
      task = Task.async(fn -> Req.request(args) end)
      ref = task.ref

      receive do
        {^ref, value} ->
          Process.demonitor(ref, [:flush])
          value

        {:abort, ^signal} when is_reference(signal) ->
          Task.shutdown(task, :brutal_kill)
          {:error, :cancel}
      after
        if(timeout > 0, do: timeout, else: :infinity) ->
          Task.shutdown(task, :brutal_kill)
          {:error, :timeout}
      end
    else
      Req.request(args)
    end
  end
end

defmodule Molecule.HTTP.Axios do
  use Agent
  @behaviour Molecule.HTTP
  alias Molecule.HTTP.{Client, Error}

  def start_link(opts) do
    defaults = Keyword.drop(opts, [:name]) |> Map.new(fn {k, v} -> {to_string(k), v} end)

    Agent.start_link(
      fn -> %{defaults: defaults, request: [], response: [], error: []} end,
      Keyword.take(opts, [:name])
    )
  end

  def create(pid, defaults) do
    original = Agent.get(pid, & &1.defaults)

    options =
      for key <- [:baseURL, :timeout, :headers, :instance],
          value = Keyword.get(defaults, key, original[to_string(key)]),
          do: {key, value}

    start_link(options)
  end

  def intercept(pid, type, callback) when type in [:request, :response, :error] do
    id = make_ref()
    Agent.update(pid, &Map.update!(&1, type, fn rows -> rows ++ [{id, callback}] end))

    fn ->
      Agent.update(pid, &Map.update!(&1, type, fn rows -> List.keydelete(rows, id, 0) end))
    end
  end

  defp apply_all(value, rows), do: Enum.reduce(rows, value, fn {_, fun}, v -> fun.(v) end)

  def sanitize_request_options(opts) do
    opts = if Map.has_key?(opts, "body"), do: Map.put(opts, "body", "[REDACTED]"), else: opts

    if opts["headers"] do
      Map.update!(opts, "headers", fn headers ->
        Map.new(headers, fn {k, v} ->
          {k, if(String.downcase(to_string(k)) == "authorization", do: "[REDACTED]", else: v)}
        end)
      end)
    else
      opts
    end
  end

  @impl true
  def request(pid, url, opts) do
    s = Agent.get(pid, & &1)
    original = apply_all(Map.put(opts, "url", url), s.request)
    headers = Map.merge(s.defaults["headers"] || %{}, original["headers"] || %{})
    actual = Map.merge(s.defaults, original) |> Map.put("headers", headers)

    try do
      result =
        case s.defaults["instance"] do
          nil -> Client.execute(:axios, original["url"], actual, original)
          fun when is_function(fun, 1) -> fun.(original)
        end

      apply_all(result, s.response)
    rescue
      e in Error ->
        safe = sanitize_request_options(original)
        response = if e.response, do: %{e.response | request: safe}
        raise apply_all(%{e | response: response, request: safe}, s.error)
    end
  end
end

defmodule Molecule.Activity.HTTP do
  @behaviour Molecule.Activity
  @impl true
  def record(opts, event) do
    logger = Molecule.Bond.get_logger()
    url = opts[:url] || System.get_env("MOLECULE_ACTIVITY_URL")

    if url in [nil, ""] do
      logger.debug.(
        "[activity] no activity URL configured (MOLECULE_ACTIVITY_URL); skipping POST"
      )
    else
      token = opts[:token] || System.get_env("MOLECULE_VAULT_TOKEN")
      app = opts[:app_id] || System.get_env("MOLECULE_APP_ID")
      headers = if token in [nil, ""], do: [], else: [{"authorization", "Bearer " <> token}]
      headers = if app in [nil, ""], do: headers, else: [{"x-molecule-app-id", app} | headers]

      case Req.post(url,
             headers: headers,
             json: event,
             retry: false,
             redirect: false,
             decode_body: false
           ) do
        {:ok, %{status: code}} when code in 200..299 ->
          :ok

        {:ok, %{status: code}} ->
          logger.warn.(
            "[activity] POST #{url} failed: #{code} #{Plug.Conn.Status.reason_phrase(code)}"
          )

        {:error, _} ->
          logger.warn.("[activity] failed to POST activity event:")
      end
    end

    :ok
  end
end
