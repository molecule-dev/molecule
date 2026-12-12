defmodule Molecule.Logger.Structured do
  @moduledoc false
  @levels ~w(trace debug info warn error silent)
  def priority(level), do: Enum.find_index(@levels, &(&1 == to_string(level))) || 0
  defp describe(nil), do: "null"
  defp describe(v) when is_list(v), do: "[ " <> Enum.map_join(v, ", ", &literal/1) <> " ]"

  defp describe(v) when is_map(v) do
    fields = Enum.map_join(v, ", ", fn {k, x} -> "#{k}: " <> literal(x) end)
    if fields == "", do: "{}", else: "{ " <> fields <> " }"
  end

  defp describe(v), do: to_string(v)
  defp literal(v) when is_binary(v), do: "'" <> String.replace(v, "'", "\\'") <> "'"
  defp literal(v), do: describe(v)
  defp format_arg("%j", x), do: Jason.encode!(x)

  defp format_arg("%i", x) do
    case Integer.parse(to_string(x)) do
      {n, _} -> to_string(n)
      _ -> "NaN"
    end
  end

  defp format_arg(f, x) when f in ["%f", "%d"] do
    case Float.parse(to_string(x)) do
      {n, rest} when f == "%f" or rest == "" ->
        if(trunc(n) == n, do: to_string(trunc(n)), else: to_string(n))

      _ ->
        "NaN"
    end
  end

  defp format_arg(_, x), do: describe(x)

  def format([s | args]) when is_binary(s) and args != [] do
    parts = Regex.split(~r/%[%sdifjoO]/, s, include_captures: true)

    {words, rest} =
      Enum.map_reduce(parts, args, fn
        "%%", [_ | _] = xs -> {"%", xs}
        <<?%, t>> = token, [x | xs] when t in ~c"sdifjoO" -> {format_arg(token, x), xs}
        part, xs -> {part, xs}
      end)

    Enum.join([Enum.join(words) | Enum.map(rest, &describe/1)], " ")
  end

  def format(args), do: Enum.map_join(args, " ", &describe/1)

  def fields(m) do
    Map.new(m, fn {k, v} ->
      if to_string(k) in ["err", "error"] and is_exception(v),
        do:
          {to_string(k),
           %{
             type: inspect(v.__struct__),
             message: Exception.message(v),
             stack: Exception.format(:error, v, [])
           }},
        else: {to_string(k), v}
    end)
  end

  def write(opts, doc, console) do
    line =
      if opts[:format] in [:console, "console"] or opts[:pretty],
        do: console.() <> "\n",
        else: Jason.encode!(doc) <> "\n"

    case opts[:destination] do
      nil -> IO.write(line)
      fun when is_function(fun, 1) -> fun.(line)
      {:file, path} -> File.write!(path, line, [:append])
      {:http, url} -> Molecule.Services.request(opts, method: :post, url: url, json: doc)
      device -> IO.binwrite(device, line)
    end
  end
end

defmodule Molecule.Logger.Pino do
  @moduledoc "Pino-compatible numeric severity and structured message sinks."
  import Molecule.Logger.Structured

  def create_child_logger(bindings, opts \\ []),
    do: create_logger(Keyword.put(opts, :bindings, bindings))

  def create_logger(opts \\ []) do
    min = priority(opts[:level] || "trace")
    {:ok, host} = :inet.gethostname()
    base = %{"pid" => String.to_integer(System.pid()), "hostname" => to_string(host)}
    base = if opts[:name], do: Map.put(base, "name", opts[:name]), else: base
    base = Map.merge(base, fields(opts[:bindings] || %{}))

    fn level, args ->
      if args != [] and priority(level) >= min do
        data =
          case args do
            [s, m] when is_binary(s) and is_map(m) ->
              Map.put(fields(m), "msg", s)

            [e] when is_exception(e) ->
              Map.put(fields(%{"err" => e}), "msg", Exception.message(e))

            [m] when is_map(m) ->
              fields(m)

            [m | tail] when is_map(m) ->
              Map.put(fields(m), "msg", format(tail))

            [single] ->
              %{"msg" => single}

            _ ->
              %{"msg" => format(args)}
          end

        doc =
          Map.merge(base, %{
            "level" => (priority(level) + 1) * 10,
            "time" => System.system_time(:millisecond)
          })
          |> Map.merge(data)

        write(opts, doc, fn ->
          "[#{Time.to_iso8601(Time.utc_now(:second))}] #{String.upcase(to_string(level))} #{doc["msg"]} #{Jason.encode!(Map.delete(data, "msg"))}"
        end)
      end

      :ok
    end
  end
end

defmodule Molecule.Logger.Winston do
  @moduledoc "Winston-compatible log records with per-destination severity thresholds."
  import Molecule.Logger.Structured

  defp target(%{type: type} = t) do
    opts = t[:options] || %{}

    case type do
      "file" ->
        {:file, Map.fetch!(opts, :filename)}

      "http" ->
        {:http, Map.fetch!(opts, :url)}

      "stream" ->
        unless is_function(opts[:stream], 1) or is_pid(opts[:stream]),
          do:
            raise(
              ArgumentError,
              "winston 'stream' transport requires options.stream (a writable stream with a write() method)."
            )

        opts.stream

      _ ->
        nil
    end
  end

  def create_logger(opts \\ []) do
    min = priority(opts[:level] || "trace")

    targets =
      for t <- opts[:transports] || [%{type: "console"}],
          do: {priority(t[:level] || opts[:level]), Keyword.put(opts, :destination, target(t))}

    fn level, args ->
      if min < 5 and args != [] do
        {message, meta} =
          case args do
            [e] when is_exception(e) ->
              {Exception.message(e), %{"stack" => Exception.format(:error, e, [])}}

            [s, m] when is_binary(s) and is_map(m) ->
              {s, fields(m)}

            _ ->
              {format(args), %{}}
          end

        label = if level == :trace, do: "silly", else: to_string(level)

        doc =
          Map.merge(meta, %{
            "timestamp" => DateTime.to_iso8601(DateTime.utc_now(:millisecond)),
            "level" => label,
            "message" => message
          })

        for {threshold, t} <- targets, priority(level) >= threshold do
          write(t, doc, fn ->
            Time.to_iso8601(Time.utc_now(:second)) <>
              " " <>
              label <>
              ": " <> message <> if(meta == %{}, do: "", else: " " <> Jason.encode!(meta))
          end)
        end
      end

      :ok
    end
  end
end
