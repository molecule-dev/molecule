defmodule Molecule.Utilities.DatabaseRemote do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-database-remote`.
  Provides SSRF-safe remote database target validation (Postgres/MySQL/SQLite),
  mutating-SQL detection, identifier quoting, and structured RemoteDbError codes.
  """
  alias Molecule.Utilities.LinkPreview

  @read_verbs MapSet.new(~w(SELECT WITH EXPLAIN SHOW DESCRIBE DESC PRAGMA VALUES TABLE))
  @pg_sslmodes ~w(disable prefer require verify-ca verify-full)

  defmodule RemoteDbError do
    defexception [:message, :code]
  end

  def default_timeout_ms, do: 30_000
  def default_max_rows, do: 1_000
  def default_pool_size, do: 4

  def quote_identifier(ident) when is_binary(ident) do
    "\"" <> String.replace(ident, "\"", "\"\"") <> "\""
  end

  def parse_mysql_database(uri_str) when is_binary(uri_str) do
    uri = URI.parse(uri_str)

    (uri.path || "")
    |> String.trim_leading("/")
    |> String.split("/")
    |> List.first()
    |> then(&if(&1 == "", do: nil, else: &1))
  end

  def is_mutating?(sql) when is_binary(sql) do
    stripped = strip_leading_sql_comments(sql)

    case Regex.run(~r/\A([A-Za-z_]+)/, stripped) do
      [_, verb] -> not MapSet.member?(@read_verbs, String.upcase(verb))
      _ -> false
    end
  end

  defp strip_leading_sql_comments(s) do
    s = String.trim_leading(s)

    cond do
      String.starts_with?(s, "--") ->
        case String.split(s, "\n", parts: 2) do
          [_, rest] -> strip_leading_sql_comments(rest)
          _ -> ""
        end

      String.starts_with?(s, "/*") ->
        case String.split(s, "*/", parts: 2) do
          [_, rest] -> strip_leading_sql_comments(rest)
          _ -> ""
        end

      true ->
        s
    end
  end

  def server_target!(url, engine, opts \\ []) do
    if not is_binary(url) or String.trim(url) == "" do
      raise RemoteDbError, code: "invalid-config", message: "connection.url is required"
    end

    uri = URI.parse(url)

    allowed_schemes =
      if engine == "postgresql", do: ["postgres", "postgresql"], else: ["mysql", "mariadb"]

    if uri.scheme == nil do
      raise RemoteDbError,
        code: "invalid-config",
        message:
          "connection.url must be a URL that names one server, such as postgresql://user:password@host:5432/database."
    end

    if uri.scheme not in allowed_schemes do
      msg =
        if engine == "postgresql" do
          ~s|connection.url must start with "postgres://" or "postgresql://". The Postgres driver opens a socket on this machine for a "socket://" URL, so no other scheme is accepted.|
        else
          ~s|connection.url must start with "mysql://" or "mariadb://". No other scheme is accepted.|
        end

      raise RemoteDbError, code: "invalid-config", message: msg
    end

    host = uri.host || ""

    cond do
      String.contains?(host, ",") ->
        raise RemoteDbError,
          code: "invalid-config",
          message:
            "connection.url names several servers. This utility connects to one, so use a URL with a single server."

      host == "" or String.contains?(host, "/") or String.contains?(host, "\\") ->
        raise RemoteDbError,
          code: "invalid-config",
          message:
            "connection.url must name a server host. A path or a Unix socket is not accepted."

      true ->
        :ok
    end

    # Validate query parameters
    if is_binary(uri.query) and uri.query != "" do
      pairs =
        uri.query
        |> String.split("&", trim: true)
        |> Enum.map(fn kv ->
          case String.split(kv, "=", parts: 2) do
            [k, v] -> {URI.decode_www_form(k), URI.decode_www_form(v)}
            [k] -> {URI.decode_www_form(k), ""}
          end
        end)

      Enum.reduce(pairs, MapSet.new(), fn {k, v}, seen ->
        if MapSet.member?(seen, k) do
          raise RemoteDbError,
            code: "invalid-config",
            message: ~s|connection.url carries "#{k}" more than once.|
        end

        allowed_key = if engine == "postgresql", do: "sslmode", else: "ssl"

        if k != allowed_key do
          hint = if engine == "postgresql", do: "Only sslmode is kept.", else: "Only ssl is kept."

          raise RemoteDbError,
            code: "invalid-config",
            message:
              ~s|connection.url carries a setting this utility does not pass to the driver: "#{k}". #{hint} Put anything else in the database user's own settings.|
        end

        if engine == "postgresql" and v not in @pg_sslmodes do
          raise RemoteDbError, code: "invalid-config", message: ~s|Invalid sslmode: "#{v}"|
        end

        MapSet.put(seen, k)
      end)
    end

    allow_priv = Keyword.get(opts, :allow_private_networks, false)

    if not allow_priv and LinkPreview.private_host?(host) do
      raise RemoteDbError,
        code: "refused-target",
        message:
          "This database is at a private, loopback or link-local address, so it was not connected. Pass `allowPrivateNetworks: true` to connectRemote to reach databases inside your own network."
    end

    %{"host" => host, "port" => uri.port, "database" => parse_mysql_database(url)}
  end

  def sqlite_file_within!(url, roots) do
    cond do
      url == ":memory:" ->
        ":memory:"

      not is_list(roots) or roots == [] ->
        raise RemoteDbError,
          code: "invalid-config",
          message:
            "SQLite files are refused until the app names the directories they may live in. Pass `sqliteRoots` to connectRemote."

      true ->
        path = String.trim_leading(url, "file:") |> Path.expand()

        ok =
          Enum.any?(roots, fn r ->
            exp = Path.expand(r)
            path == exp or String.starts_with?(path, exp <> "/")
          end)

        if not ok do
          raise RemoteDbError,
            code: "invalid-config",
            message: "The SQLite file is outside the directories named in `sqliteRoots`."
        end

        path
    end
  end
end

defmodule Molecule.Utilities.FormulaEngine do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-formula-engine`.
  Full Excel-compatible spreadsheet formula tokenizer, recursive-descent parser,
  evaluator (44 built-in functions + error propagation + Excel serial dates),
  and reactive `Sheet` with Kahn topological recomputation and cycle (`#CIRC!`) detection.
  """

  @epoch_unix_ms -2_209_161_600_000
  @ms_per_day 86_400_000
  @error_codes ~w(#DIV/0! #VALUE! #REF! #NAME? #NUM! #N/A #CIRC!)

  def make_error(code, message \\ nil) do
    base = %{"type" => "error", "code" => code}
    if message, do: Map.put(base, "message", message), else: base
  end

  def error?(%{"type" => "error", "code" => _}), do: true
  def error?(_), do: false

  def first_error(vals) when is_list(vals), do: Enum.find(vals, &error?/1)

  # ── Cell references & coordinates ────────────────────────────────────────

  def column_letters_to_index(letters) when is_binary(letters) do
    up = String.upcase(letters)

    if not Regex.match?(~r/\A[A-Z]+\z/, up) do
      raise "Invalid column letter: #{letters}"
    end

    up
    |> :binary.bin_to_list()
    |> Enum.reduce(0, fn ch, acc -> acc * 26 + (ch - ?A + 1) end)
    |> Kernel.-(1)
  end

  def column_index_to_letters(index) when is_integer(index) and index >= 0 do
    do_col_letters(index, "")
  end

  def column_index_to_letters(index), do: raise("Invalid column index: #{index}")

  defp do_col_letters(n, acc) when n < 26, do: <<?A + n>> <> acc
  defp do_col_letters(n, acc), do: do_col_letters(div(n, 26) - 1, <<?A + rem(n, 26)>> <> acc)

  def parse_cell_reference(ref) when is_binary(ref) do
    case Regex.run(~r/\A\$?([A-Za-z]+)\$?([1-9][0-9]*)\z/, String.trim(ref)) do
      [_, col_str, row_str] ->
        %{"col" => column_letters_to_index(col_str), "row" => String.to_integer(row_str) - 1}

      _ ->
        nil
    end
  end

  def parse_cell_range(ref) when is_binary(ref) do
    case String.split(ref, ":") do
      [a, b] ->
        with %{} = ca <- parse_cell_reference(a), %{} = cb <- parse_cell_reference(b) do
          %{
            "start" => %{"col" => min(ca["col"], cb["col"]), "row" => min(ca["row"], cb["row"])},
            "end" => %{"col" => max(ca["col"], cb["col"]), "row" => max(ca["row"], cb["row"])}
          }
        else
          _ -> nil
        end

      _ ->
        nil
    end
  end

  def format_cell_reference(%{"col" => col, "row" => row}) do
    column_index_to_letters(col) <> Integer.to_string(row + 1)
  end

  def coord_key(%{"col" => col, "row" => row}), do: "#{col},#{row}"

  def iterate_range(%{
        "start" => %{"col" => c1, "row" => r1},
        "end" => %{"col" => c2, "row" => r2}
      }) do
    for r <- r1..r2, c <- c1..c2, do: %{"col" => c, "row" => r}
  end

  # ── Value coercions & dates ──────────────────────────────────────────────

  def date_to_serial(%DateTime{} = dt) do
    (DateTime.to_unix(dt, :millisecond) - @epoch_unix_ms) / @ms_per_day
  end

  def serial_to_date(serial) when is_number(serial) do
    ms = round(@epoch_unix_ms + serial * @ms_per_day)
    DateTime.from_unix!(ms, :millisecond)
  end

  def to_number(v) do
    cond do
      error?(v) ->
        v

      v == nil ->
        0

      v == true ->
        1

      v == false ->
        0

      is_number(v) ->
        v

      match?(%DateTime{}, v) ->
        date_to_serial(v)

      is_binary(v) ->
        t = String.trim(v)

        if t == "" do
          0
        else
          case Float.parse(t) do
            {n, ""} -> if trunc(n) == n and not String.contains?(t, "."), do: trunc(n), else: n
            _ -> make_error("#VALUE!")
          end
        end

      true ->
        make_error("#VALUE!")
    end
  end

  def to_string_value(v) do
    cond do
      error?(v) -> v
      v == nil -> ""
      v == true -> "TRUE"
      v == false -> "FALSE"
      match?(%DateTime{}, v) -> DateTime.to_iso8601(v)
      is_integer(v) -> Integer.to_string(v)
      is_float(v) -> if trunc(v) == v, do: Integer.to_string(trunc(v)), else: Float.to_string(v)
      is_binary(v) -> v
      true -> to_string(v)
    end
  end

  def to_boolean(v) do
    cond do
      error?(v) ->
        v

      v == nil ->
        false

      is_boolean(v) ->
        v

      is_number(v) ->
        v != 0

      is_binary(v) ->
        case String.upcase(String.trim(v)) do
          "TRUE" -> true
          "FALSE" -> false
          _ -> make_error("#VALUE!")
        end

      true ->
        make_error("#VALUE!")
    end
  end

  def compare_values(l, r) do
    cond do
      is_binary(l) and is_binary(r) ->
        sl = String.downcase(l)
        sr = String.downcase(r)

        cond do
          sl < sr -> -1
          sl > sr -> 1
          true -> 0
        end

      is_binary(l) ->
        1

      is_binary(r) ->
        -1

      true ->
        nl = if is_boolean(l), do: if(l, do: 1, else: 0), else: to_number(l)
        nr = if is_boolean(r), do: if(r, do: 1, else: 0), else: to_number(r)

        cond do
          nl < nr -> -1
          nl > nr -> 1
          true -> 0
        end
    end
  end

  # ── Tokenizer ────────────────────────────────────────────────────────────

  def tokenize(input) when is_binary(input) do
    s = String.trim_leading(input)
    s = if String.starts_with?(s, "="), do: String.slice(s, 1..-1//1), else: s
    do_tokenize(s, 0, [])
  end

  defp do_tokenize(s, i, acc) when i >= byte_size(s), do: Enum.reverse(acc)

  defp do_tokenize(s, i, acc) do
    ch = binary_part(s, i, 1)

    cond do
      ch in [" ", "\t", "\r", "\n"] ->
        do_tokenize(s, i + 1, acc)

      ch == "\"" ->
        {str, next_i} = read_string(s, i + 1, i, "")
        do_tokenize(s, next_i, [{:string, str, i} | acc])

      ch == "#" ->
        rest = binary_part(s, i, byte_size(s) - i)

        case Enum.find(@error_codes, &String.starts_with?(rest, &1)) do
          nil -> raise "Unrecognized error code at position #{i}"
          code -> do_tokenize(s, i + byte_size(code), [{:error, code, i} | acc])
        end

      ch in ["(", ")", ",", "+", "-", "*", "/", "^", "%", "&", "="] ->
        do_tokenize(s, i + 1, [{:op, ch, i} | acc])

      ch == "<" ->
        nxt = if i + 1 < byte_size(s), do: binary_part(s, i + 1, 1), else: ""

        case nxt do
          "=" -> do_tokenize(s, i + 2, [{:op, "<=", i} | acc])
          ">" -> do_tokenize(s, i + 2, [{:op, "<>", i} | acc])
          _ -> do_tokenize(s, i + 1, [{:op, "<", i} | acc])
        end

      ch == ">" ->
        nxt = if i + 1 < byte_size(s), do: binary_part(s, i + 1, 1), else: ""

        case nxt do
          "=" -> do_tokenize(s, i + 2, [{:op, ">=", i} | acc])
          _ -> do_tokenize(s, i + 1, [{:op, ">", i} | acc])
        end

      Regex.match?(~r/\A[0-9.]/, ch) ->
        rest = binary_part(s, i, byte_size(s) - i)
        [num_s] = Regex.run(~r/\A[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|\A\.[0-9]+/, rest)

        val =
          if String.contains?(num_s, [".", "e", "E"]),
            do:
              String.to_float(if(String.starts_with?(num_s, "."), do: "0" <> num_s, else: num_s)),
            else: String.to_integer(num_s)

        do_tokenize(s, i + byte_size(num_s), [{:number, val, i} | acc])

      Regex.match?(~r/\A[A-Za-z_$]/, ch) ->
        rest = binary_part(s, i, byte_size(s) - i)
        [ident] = Regex.run(~r/\A[A-Za-z_$][A-Za-z0-9_$:]*/, rest)
        next_i = i + byte_size(ident)
        up = String.upcase(ident)

        tok =
          cond do
            String.contains?(ident, ":") -> {:range, ident, i}
            up == "TRUE" -> {:bool, true, i}
            up == "FALSE" -> {:bool, false, i}
            true -> {:ident, ident, i}
          end

        do_tokenize(s, next_i, [tok | acc])

      true ->
        raise "Unexpected character '#{ch}' at position #{i}"
    end
  end

  defp read_string(s, i, start, _acc) when i >= byte_size(s),
    do: raise("Unterminated string literal at position #{start}")

  defp read_string(s, i, start, acc) do
    case binary_part(s, i, 1) do
      "\"" ->
        if i + 1 < byte_size(s) and binary_part(s, i + 1, 1) == "\"" do
          read_string(s, i + 2, start, acc <> "\"")
        else
          {acc, i + 1}
        end

      ch ->
        read_string(s, i + 1, start, acc <> ch)
    end
  end

  # ── Recursive-descent Parser ─────────────────────────────────────────────

  def parse_formula(input) when is_binary(input) do
    tokens = tokenize(input)
    if tokens == [], do: raise("Empty formula")
    {node, rest} = parse_comparison(tokens)

    case rest do
      [] -> node
      [{_, val, pos} | _] -> raise "Unexpected token '#{val}' at position #{pos}"
    end
  end

  defp parse_comparison(toks) do
    {left, rest} = parse_concat(toks)
    parse_comparison_loop(left, rest)
  end

  defp parse_comparison_loop(left, [{:op, op, _} | rest])
       when op in ["=", "<>", "<", "<=", ">", ">="] do
    {right, rest2} = parse_concat(rest)
    parse_comparison_loop({:binop, op, left, right}, rest2)
  end

  defp parse_comparison_loop(left, rest), do: {left, rest}

  defp parse_concat(toks) do
    {left, rest} = parse_add(toks)
    parse_concat_loop(left, rest)
  end

  defp parse_concat_loop(left, [{:op, "&", _} | rest]) do
    {right, rest2} = parse_add(rest)
    parse_concat_loop({:binop, "&", left, right}, rest2)
  end

  defp parse_concat_loop(left, rest), do: {left, rest}

  defp parse_add(toks) do
    {left, rest} = parse_mul(toks)
    parse_add_loop(left, rest)
  end

  defp parse_add_loop(left, [{:op, op, _} | rest]) when op in ["+", "-"] do
    {right, rest2} = parse_mul(rest)
    parse_add_loop({:binop, op, left, right}, rest2)
  end

  defp parse_add_loop(left, rest), do: {left, rest}

  defp parse_mul(toks) do
    {left, rest} = parse_pow(toks)
    parse_mul_loop(left, rest)
  end

  defp parse_mul_loop(left, [{:op, op, _} | rest]) when op in ["*", "/"] do
    {right, rest2} = parse_pow(rest)
    parse_mul_loop({:binop, op, left, right}, rest2)
  end

  defp parse_mul_loop(left, rest), do: {left, rest}

  defp parse_pow(toks) do
    {left, rest} = parse_postfix(toks)

    case rest do
      [{:op, "^", _} | rest2] ->
        {right, rest3} = parse_pow(rest2)
        {{:binop, "^", left, right}, rest3}

      _ ->
        {left, rest}
    end
  end

  defp parse_postfix(toks) do
    {node, rest} = parse_unary(toks)
    parse_percent_loop(node, rest)
  end

  defp parse_percent_loop(node, [{:op, "%", _} | rest]),
    do: parse_percent_loop({:percent, node}, rest)

  defp parse_percent_loop(node, rest), do: {node, rest}

  defp parse_unary([{:op, op, _} | rest]) when op in ["+", "-"] do
    {node, rest2} = parse_unary(rest)
    {{:unary, op, node}, rest2}
  end

  defp parse_unary(toks), do: parse_primary(toks)

  defp parse_primary([]), do: raise("Unexpected end of formula")
  defp parse_primary([{:number, v, _} | rest]), do: {{:lit, v}, rest}
  defp parse_primary([{:string, v, _} | rest]), do: {{:lit, v}, rest}
  defp parse_primary([{:bool, v, _} | rest]), do: {{:lit, v}, rest}
  defp parse_primary([{:error, c, _} | rest]), do: {{:lit, make_error(c)}, rest}

  defp parse_primary([{:op, "(", _} | rest]) do
    {node, rest2} = parse_comparison(rest)

    case rest2 do
      [{:op, ")", _} | rest3] -> {node, rest3}
      [{_, _, pos} | _] -> raise "Expected ')' at position #{pos}"
      [] -> raise "Expected ')' at position end"
    end
  end

  defp parse_primary([{:range, val, pos} | rest]) do
    case parse_cell_range(val) do
      nil -> raise "Invalid range '#{val}' at position #{pos}"
      r -> {{:range, r}, rest}
    end
  end

  defp parse_primary([{:ident, name, _}, {:op, "(", _} | rest]) do
    {args, rest2} = parse_args(rest, [])
    {{:call, String.upcase(name), args}, rest2}
  end

  defp parse_primary([{:ident, name, _} | rest]) do
    case parse_cell_reference(name) do
      %{} = coord -> {{:cell, coord}, rest}
      nil -> {{:unknown_ident, name}, rest}
    end
  end

  defp parse_primary([{_, val, pos} | _]),
    do: raise("Unexpected token '#{val}' at position #{pos}")

  defp parse_args([{:op, ")", _} | rest], acc), do: {Enum.reverse(acc), rest}

  defp parse_args(toks, acc) do
    {arg, rest} = parse_comparison(toks)

    case rest do
      [{:op, ",", _} | rest2] -> parse_args(rest2, [arg | acc])
      [{:op, ")", _} | rest2] -> {Enum.reverse([arg | acc]), rest2}
      [{_, _, pos} | _] -> raise "Expected ')' at position #{pos}"
      [] -> raise "Expected ')' at position end"
    end
  end

  # ── Reference collector & Topological sort ───────────────────────────────

  def collect_references({:cell, coord}), do: [coord]
  def collect_references({:range, range}), do: iterate_range(range)
  def collect_references({:binop, _, l, r}), do: collect_references(l) ++ collect_references(r)
  def collect_references({:unary, _, x}), do: collect_references(x)
  def collect_references({:percent, x}), do: collect_references(x)
  def collect_references({:call, _, args}), do: Enum.flat_map(args, &collect_references/1)
  def collect_references(_), do: []

  # ── Evaluator ────────────────────────────────────────────────────────────

  def evaluate(node, resolve_cell, opts \\ []) do
    case node do
      {:lit, v} ->
        v

      {:cell, coord} ->
        resolve_cell.(coord)

      {:range, %{"start" => start}} ->
        resolve_cell.(start)

      {:unknown_ident, name} ->
        make_error("#NAME?", "Unknown function: #{name}")

      {:unary, op, x} ->
        v = evaluate(x, resolve_cell, opts)
        n = to_number(v)
        if error?(n), do: n, else: if(op == "-", do: -n, else: n)

      {:percent, x} ->
        v = evaluate(x, resolve_cell, opts)
        n = to_number(v)
        if error?(n), do: n, else: n / 100

      {:binop, op, l, r} ->
        lv = evaluate(l, resolve_cell, opts)
        rv = evaluate(r, resolve_cell, opts)

        case first_error([lv, rv]) do
          %{} = err -> err
          nil -> eval_binop(op, lv, rv)
        end

      {:call, name, args} ->
        eval_call(name, args, resolve_cell, opts)
    end
  end

  defp eval_binop("&", lv, rv) do
    ls = to_string_value(lv)
    rs = to_string_value(rv)
    first_error([ls, rs]) || ls <> rs
  end

  defp eval_binop(op, lv, rv) when op in ["=", "<>", "<", "<=", ">", ">="] do
    c = compare_values(lv, rv)

    case op do
      "=" -> c == 0
      "<>" -> c != 0
      "<" -> c < 0
      "<=" -> c <= 0
      ">" -> c > 0
      ">=" -> c >= 0
    end
  end

  defp eval_binop(op, lv, rv) do
    ln = to_number(lv)
    rn = to_number(rv)

    case first_error([ln, rn]) do
      %{} = err ->
        err

      nil ->
        case op do
          "+" -> ln + rn
          "-" -> ln - rn
          "*" -> ln * rn
          "/" -> if rn == 0, do: make_error("#DIV/0!"), else: ln / rn
          "^" -> :math.pow(ln * 1.0, rn * 1.0)
        end
    end
  end

  defp expand_args(args, resolve_cell, opts) do
    Enum.flat_map(args, fn
      {:range, range} -> Enum.map(iterate_range(range), resolve_cell)
      arg -> [evaluate(arg, resolve_cell, opts)]
    end)
  end

  defp eval_call("IF", args, res, opts) do
    cond_val = evaluate(Enum.at(args, 0), res, opts)

    case to_boolean(cond_val) do
      %{} = err -> err
      true -> evaluate(Enum.at(args, 1), res, opts)
      false -> if length(args) >= 3, do: evaluate(Enum.at(args, 2), res, opts), else: false
    end
  end

  defp eval_call("IFERROR", [val_n, fb_n], res, opts) do
    v = evaluate(val_n, res, opts)
    if error?(v), do: evaluate(fb_n, res, opts), else: v
  end

  defp eval_call("ISERROR", [a], res, opts), do: error?(evaluate(a, res, opts))
  defp eval_call("ISNUMBER", [a], res, opts), do: is_number(evaluate(a, res, opts))
  defp eval_call("ISBLANK", [a], res, opts), do: evaluate(a, res, opts) in [nil, ""]

  defp eval_call("IFS", args, res, opts) do
    args
    |> Enum.chunk_every(2)
    |> Enum.reduce_while(make_error("#N/A"), fn
      [c_n, v_n], acc ->
        case to_boolean(evaluate(c_n, res, opts)) do
          %{} = err -> {:halt, err}
          true -> {:halt, evaluate(v_n, res, opts)}
          false -> {:cont, acc}
        end

      _, acc ->
        {:halt, acc}
    end)
  end

  defp eval_call("SWITCH", [expr_n | rest], res, opts) do
    target = evaluate(expr_n, res, opts)

    if error?(target) do
      target
    else
      do_switch(target, rest, res, opts)
    end
  end

  defp eval_call(name, args, res, opts)
       when name in ["SUM", "AVERAGE", "AVG", "MIN", "MAX", "COUNT", "COUNTA"] do
    vals = expand_args(args, res, opts)

    case first_error(vals) do
      %{} = err ->
        err

      nil ->
        nums = Enum.filter(vals, &is_number/1)

        case name do
          "SUM" ->
            Enum.sum(nums)

          n when n in ["AVERAGE", "AVG"] ->
            if nums == [], do: make_error("#DIV/0!"), else: Enum.sum(nums) / length(nums)

          "MIN" ->
            if nums == [], do: 0, else: Enum.min(nums)

          "MAX" ->
            if nums == [], do: 0, else: Enum.max(nums)

          "COUNT" ->
            Enum.count(vals, &(is_number(&1) or match?(%DateTime{}, &1)))

          "COUNTA" ->
            Enum.count(vals, &(&1 not in [nil, ""]))
        end
    end
  end

  defp eval_call("COUNTIF", [range_n, crit_n], res, opts) do
    vals = expand_args([range_n], res, opts)
    crit = evaluate(crit_n, res, opts)
    if error?(crit), do: crit, else: Enum.count(vals, &matches_criteria?(&1, crit))
  end

  defp eval_call("SUMIF", args, res, opts) do
    range_vals = expand_args([Enum.at(args, 0)], res, opts)
    crit = evaluate(Enum.at(args, 1), res, opts)

    sum_vals =
      if length(args) >= 3, do: expand_args([Enum.at(args, 2)], res, opts), else: range_vals

    if error?(crit) do
      crit
    else
      Enum.zip(range_vals, sum_vals)
      |> Enum.reduce(0, fn {v, sv}, acc ->
        if matches_criteria?(v, crit) and is_number(sv), do: acc + sv, else: acc
      end)
    end
  end

  defp eval_call("AND", args, res, opts) do
    vals = expand_args(args, res, opts)
    first_error(vals) || Enum.all?(vals, &(to_boolean(&1) == true))
  end

  defp eval_call("OR", args, res, opts) do
    vals = expand_args(args, res, opts)
    first_error(vals) || Enum.any?(vals, &(to_boolean(&1) == true))
  end

  defp eval_call("NOT", [a], res, opts) do
    case to_boolean(evaluate(a, res, opts)) do
      %{} = err -> err
      b -> not b
    end
  end

  defp eval_call(name, args, res, opts) when name in ["CONCAT", "CONCATENATE"] do
    vals = expand_args(args, res, opts) |> Enum.map(&to_string_value/1)
    first_error(vals) || Enum.join(vals, "")
  end

  defp eval_call("LEFT", args, res, opts) do
    s = to_string_value(evaluate(Enum.at(args, 0), res, opts))
    n = if length(args) >= 2, do: to_number(evaluate(Enum.at(args, 1), res, opts)), else: 1
    first_error([s, n]) || String.slice(s, 0, max(0, trunc(n)))
  end

  defp eval_call("RIGHT", args, res, opts) do
    s = to_string_value(evaluate(Enum.at(args, 0), res, opts))
    n = if length(args) >= 2, do: to_number(evaluate(Enum.at(args, 1), res, opts)), else: 1

    first_error([s, n]) ||
      String.slice(s, max(0, String.length(s) - max(0, trunc(n))), max(0, trunc(n)))
  end

  defp eval_call("MID", [s_n, st_n, len_n], res, opts) do
    s = to_string_value(evaluate(s_n, res, opts))
    st = to_number(evaluate(st_n, res, opts))
    len = to_number(evaluate(len_n, res, opts))
    first_error([s, st, len]) || String.slice(s, max(0, trunc(st) - 1), max(0, trunc(len)))
  end

  defp eval_call("LEN", [a], res, opts) do
    s = to_string_value(evaluate(a, res, opts))
    if error?(s), do: s, else: String.length(s)
  end

  defp eval_call("TRIM", [a], res, opts) do
    s = to_string_value(evaluate(a, res, opts))
    if error?(s), do: s, else: s |> String.replace(~r/\s+/, " ") |> String.trim()
  end

  defp eval_call("UPPER", [a], res, opts) do
    s = to_string_value(evaluate(a, res, opts))
    if error?(s), do: s, else: String.upcase(s)
  end

  defp eval_call("LOWER", [a], res, opts) do
    s = to_string_value(evaluate(a, res, opts))
    if error?(s), do: s, else: String.downcase(s)
  end

  defp eval_call("SUBSTITUTE", args, res, opts) do
    text = to_string_value(evaluate(Enum.at(args, 0), res, opts))
    old = to_string_value(evaluate(Enum.at(args, 1), res, opts))
    new = to_string_value(evaluate(Enum.at(args, 2), res, opts))

    case first_error([text, old, new]) do
      %{} = err ->
        err

      nil ->
        if length(args) >= 4 do
          inst = trunc(to_number(evaluate(Enum.at(args, 3), res, opts)))
          replace_nth(text, old, new, inst)
        else
          String.replace(text, old, new)
        end
    end
  end

  defp eval_call("ROUND", args, res, opts) do
    n = to_number(evaluate(Enum.at(args, 0), res, opts))
    d = if length(args) >= 2, do: trunc(to_number(evaluate(Enum.at(args, 1), res, opts))), else: 0

    if error?(n) do
      n
    else
      factor = :math.pow(10, d)
      res_v = Float.round(n * factor) / factor
      if d <= 0 and trunc(res_v) == res_v, do: trunc(res_v), else: res_v
    end
  end

  defp eval_call("ABS", [a], res, opts) do
    n = to_number(evaluate(a, res, opts))
    if error?(n), do: n, else: abs(n)
  end

  defp eval_call("MOD", [a_n, b_n], res, opts) do
    a = to_number(evaluate(a_n, res, opts))
    b = to_number(evaluate(b_n, res, opts))

    cond do
      error?(a) -> a
      error?(b) -> b
      b == 0 -> make_error("#DIV/0!")
      true -> a - b * floor(a / b)
    end
  end

  defp eval_call("POWER", [a_n, b_n], res, opts) do
    a = to_number(evaluate(a_n, res, opts))
    b = to_number(evaluate(b_n, res, opts))
    first_error([a, b]) || :math.pow(a * 1.0, b * 1.0)
  end

  defp eval_call("SQRT", [a], res, opts) do
    n = to_number(evaluate(a, res, opts))

    cond do
      error?(n) -> n
      n < 0 -> make_error("#NUM!")
      true -> :math.sqrt(n * 1.0)
    end
  end

  defp eval_call("INT", [a], res, opts) do
    n = to_number(evaluate(a, res, opts))
    if error?(n), do: n, else: floor(n)
  end

  defp eval_call("CEILING", args, res, opts) do
    n = to_number(evaluate(Enum.at(args, 0), res, opts))
    sig = if length(args) >= 2, do: to_number(evaluate(Enum.at(args, 1), res, opts)), else: 1

    cond do
      error?(n) -> n
      error?(sig) -> sig
      sig == 0 -> 0
      true -> Float.ceil(n / sig) * sig
    end
  end

  defp eval_call("FLOOR", args, res, opts) do
    n = to_number(evaluate(Enum.at(args, 0), res, opts))
    sig = if length(args) >= 2, do: to_number(evaluate(Enum.at(args, 1), res, opts)), else: 1

    cond do
      error?(n) -> n
      error?(sig) -> sig
      sig == 0 -> make_error("#DIV/0!")
      true -> floor(n / sig) * sig
    end
  end

  defp eval_call("DATE", [y_n, m_n, d_n], res, opts) do
    y = trunc(to_number(evaluate(y_n, res, opts)))
    m = trunc(to_number(evaluate(m_n, res, opts)))
    d = trunc(to_number(evaluate(d_n, res, opts)))
    yr = if y < 100, do: y + 1900, else: y
    {:ok, dt} = DateTime.new(Date.new!(yr, m, d), ~T[00:00:00], "Etc/UTC")
    dt
  end

  defp eval_call("TODAY", [], _res, opts) do
    now = Keyword.get(opts, :now, DateTime.utc_now())
    {:ok, dt} = DateTime.new(DateTime.to_date(now), ~T[00:00:00], "Etc/UTC")
    dt
  end

  defp eval_call("NOW", [], _res, opts), do: Keyword.get(opts, :now, DateTime.utc_now())
  defp eval_call("YEAR", [a], res, opts), do: to_dt(evaluate(a, res, opts)).year
  defp eval_call("MONTH", [a], res, opts), do: to_dt(evaluate(a, res, opts)).month
  defp eval_call("DAY", [a], res, opts), do: to_dt(evaluate(a, res, opts)).day

  defp eval_call(name, [s_n, e_n, u_n], res, opts) when name in ["DATEDIFF", "DATEDIF"] do
    s = to_dt(evaluate(s_n, res, opts))
    e = to_dt(evaluate(e_n, res, opts))
    unit = evaluate(u_n, res, opts) |> to_string_value() |> String.upcase()
    diff_ms = DateTime.diff(e, s, :millisecond)

    case unit do
      "D" -> trunc(diff_ms / @ms_per_day)
      "H" -> trunc(diff_ms / 3_600_000)
      "MIN" -> trunc(diff_ms / 60_000)
      "S" -> trunc(diff_ms / 1_000)
      "Y" -> e.year - s.year
      "M" -> (e.year - s.year) * 12 + (e.month - s.month)
      _ -> make_error("#NUM!", "Unknown unit: #{unit}")
    end
  end

  defp eval_call(name, _args, _res, _opts), do: make_error("#NAME?", "Unknown function: #{name}")

  defp do_switch(_target, [], _res, _opts), do: make_error("#N/A")
  defp do_switch(_target, [default], res, opts), do: evaluate(default, res, opts)

  defp do_switch(target, [case_n, val_n | rest], res, opts) do
    cv = evaluate(case_n, res, opts)

    if compare_values(target, cv) == 0,
      do: evaluate(val_n, res, opts),
      else: do_switch(target, rest, res, opts)
  end

  defp matches_criteria?(val, crit) when is_binary(crit) do
    case Regex.run(~r/\A(<=|>=|<>|<|>|=)(.*)\z/, crit) do
      [_, op, rhs] ->
        rhs_val =
          case Float.parse(rhs) do
            {n, ""} -> n
            _ -> rhs
          end

        eval_binop(op, val, rhs_val)

      _ ->
        pat =
          "^" <>
            (Regex.escape(crit) |> String.replace("\\*", ".*") |> String.replace("\\?", ".")) <>
            "$"

        Regex.match?(Regex.compile!(pat, "i"), to_string_value(val))
    end
  end

  defp matches_criteria?(val, crit), do: compare_values(val, crit) == 0

  defp replace_nth(text, old, new, n) when n >= 1 do
    parts = String.split(text, old)

    if length(parts) > n do
      {left, right} = Enum.split(parts, n)
      Enum.join(left, old) <> new <> Enum.join(right, old)
    else
      text
    end
  end

  defp to_dt(%DateTime{} = dt), do: dt
  defp to_dt(n) when is_number(n), do: serial_to_date(n)

  # ── Reactive Sheet with Cycle Detection ──────────────────────────────────

  def new_sheet(opts \\ []) do
    %{
      num_cols: Keyword.get(opts, :num_cols, 16_384),
      num_rows: Keyword.get(opts, :num_rows, 1_048_576),
      values: %{},
      formulas: %{}
    }
  end

  def set_value(sheet, ref, val) do
    key = validate_sheet_ref!(sheet, ref)

    sheet
    |> put_in([:values, key], val)
    |> update_in([:formulas], &Map.delete(&1, key))
    |> recompute_all()
  end

  def set_formula(sheet, ref, formula) do
    key = validate_sheet_ref!(sheet, ref)
    sheet |> put_in([:formulas, key], formula) |> recompute_all()
  end

  def get_value(sheet, ref) do
    key = validate_sheet_ref!(sheet, ref)
    Map.get(sheet.values, key)
  end

  def recompute_all(sheet) do
    keys = Map.keys(sheet.formulas)

    parsed =
      Map.new(keys, fn k ->
        try do
          ast = parse_formula(sheet.formulas[k])
          deps = ast |> collect_references() |> Enum.map(&coord_key/1) |> Enum.uniq()
          {k, {:ok, ast, deps}}
        rescue
          _ -> {k, :parse_err}
        end
      end)

    # Kahn topological sort over formula nodes
    key_set = MapSet.new(keys)

    in_deg =
      Map.new(keys, fn k ->
        case parsed[k] do
          {:ok, _, deps} -> {k, Enum.count(deps, &MapSet.member?(key_set, &1))}
          _ -> {k, 0}
        end
      end)

    rev_edges =
      Enum.reduce(keys, %{}, fn k, acc ->
        case parsed[k] do
          {:ok, _, deps} ->
            Enum.reduce(deps, acc, fn d, a ->
              if MapSet.member?(key_set, d), do: Map.update(a, d, [k], &[k | &1]), else: a
            end)

          _ ->
            acc
        end
      end)

    q = Enum.filter(keys, &(in_deg[&1] == 0))
    {order, _rem_deg} = kahn_loop(q, in_deg, rev_edges, [])
    order_set = MapSet.new(order)
    cycle_nodes = Enum.reject(keys, &MapSet.member?(order_set, &1))

    vals =
      Enum.reduce(cycle_nodes, sheet.values, fn k, acc ->
        Map.put(acc, k, make_error("#CIRC!"))
      end)

    vals =
      Enum.reduce(order, vals, fn k, acc ->
        v =
          case parsed[k] do
            :parse_err -> make_error("#VALUE!")
            {:ok, ast, _} -> evaluate(ast, fn coord -> Map.get(acc, coord_key(coord)) end)
          end

        Map.put(acc, k, v)
      end)

    %{sheet | values: vals}
  end

  defp kahn_loop([], deg, _rev, acc), do: {Enum.reverse(acc), deg}

  defp kahn_loop([u | rest], deg, rev, acc) do
    neighbors = Map.get(rev, u, [])

    {next_q, next_deg} =
      Enum.reduce(neighbors, {rest, deg}, fn v, {q, d} ->
        nd = Map.update!(d, v, &(&1 - 1))
        if nd[v] == 0, do: {q ++ [v], nd}, else: {q, nd}
      end)

    kahn_loop(next_q, next_deg, rev, [u | acc])
  end

  defp validate_sheet_ref!(sheet, ref) do
    case parse_cell_reference(ref) do
      nil ->
        raise "Invalid cell reference: #{ref}"

      %{"col" => c, "row" => r} = coord ->
        if c >= sheet.num_cols or r >= sheet.num_rows do
          raise "Reference out of bounds: #{ref}"
        end

        coord_key(coord)
    end
  end
end

defmodule Molecule.Utilities.GitWorkspace do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-git-workspace`.
  Provides hermetic git argument construction, repo discovery, checkpointing,
  bundling, bundle verification, and workspace reconstruction verification.
  """

  @default_skip_dirs ~w(node_modules .git .pnpm-store .yarn bower_components __pycache__)
  @unreadable_reasons %{
    "gitRefused" => "git-refused",
    "skippedDirectory" => "skipped-directory",
    "depthLimit" => "depth-limit",
    "unreadableDirectory" => "unreadable-directory",
    "symlinkedDirectory" => "symlinked-directory"
  }
  @mismatch_kinds %{
    "unarchivedRepo" => "unarchived-repo",
    "unverifiableRepo" => "unverifiable-repo",
    "bundleUnrestorable" => "bundle-unrestorable",
    "headMismatch" => "head-mismatch",
    "refMismatch" => "ref-mismatch",
    "contentMismatch" => "content-mismatch",
    "unattestableContent" => "unattestable-content",
    "uncommittedWork" => "uncommitted-work",
    "enumerationIncomplete" => "enumeration-incomplete"
  }
  @hermetic_args [
    "-c",
    "status.showUntrackedFiles=all",
    "-c",
    "core.excludesFile=/dev/null",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null/molecule-archiver-no-hooks",
    "-c",
    "core.quotePath=false",
    "-c",
    "core.precomposeUnicode=false",
    "-c",
    "core.ignorecase=false",
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.ignoreSubmodules=none"
  ]

  def default_skip_dirs, do: @default_skip_dirs
  def unreadable_reasons, do: @unreadable_reasons
  def reconstruction_mismatch_kinds, do: @mismatch_kinds
  def hermetic_args, do: @hermetic_args

  def verify_bundle(exec, bundle_path, scratch_git_dir) when is_function(exec, 2) do
    init = exec.(@hermetic_args ++ ["init", "--bare", "--quiet", "--", scratch_git_dir], %{})

    if init["exitCode"] != 0 do
      false
    else
      ver =
        exec.(
          @hermetic_args ++
            ["--git-dir=#{scratch_git_dir}", "bundle", "verify", "--", bundle_path],
          %{}
        )

      ver["exitCode"] == 0
    end
  end

  def checkpoint_repo(exec, repo_path, message) when is_function(exec, 2) do
    if not is_binary(message) or String.trim(message) == "" do
      raise "checkpointRepo requires a non-empty commit message"
    end

    st = exec.(@hermetic_args ++ ["-C", repo_path, "status", "--porcelain", "-z", "-uall"], %{})

    if st["exitCode"] == 0 and String.trim(st["stdout"] || "") == "" do
      nil
    else
      _ = exec.(@hermetic_args ++ ["-C", repo_path, "add", "-A"], %{})
      diff = exec.(@hermetic_args ++ ["-C", repo_path, "diff", "--cached", "--quiet"], %{})

      if diff["exitCode"] == 0 do
        nil
      else
        _ =
          exec.(
            @hermetic_args ++
              [
                "-C",
                repo_path,
                "-c",
                "user.name=molecule.dev archiver",
                "-c",
                "user.email=archiver@molecule.dev",
                "commit",
                "--no-verify",
                "--no-gpg-sign",
                "-m",
                message
              ],
            %{}
          )

        rev = exec.(@hermetic_args ++ ["-C", repo_path, "rev-parse", "HEAD"], %{})
        String.trim(rev["stdout"] || "")
      end
    end
  end

  def bundle_repo(exec, repo_path, bundle_path) when is_function(exec, 2) do
    res =
      exec.(
        @hermetic_args ++ ["-C", repo_path, "bundle", "create", "--", bundle_path, "--all"],
        %{}
      )

    if res["exitCode"] != 0 do
      raise "git bundle create failed: #{res["stderr"]}"
    end

    :ok
  end
end

defmodule Molecule.Utilities.Imap do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-imap`.
  Parses RFC 822 headers (with folding & multi-value aggregation), flattens
  MIME body structures, classifies text/attachment parts, and normalizes IMAP envelopes.
  """

  defmodule ImapError do
    defexception [:message, :code]
  end

  def parse_headers(raw) when is_binary(raw) do
    unfolded = Regex.replace(~r/\r?\n[\t ]+/, raw, " ")

    unfolded
    |> String.split(~r/\r?\n/, trim: true)
    |> Enum.reduce(%{}, fn line, acc ->
      case Regex.run(~r/\A([!-9;-~]+):[\t ]?(.*)\z/, line) do
        [_, k, v] ->
          key = String.downcase(k)

          Map.update(acc, key, v, fn
            existing when is_list(existing) -> existing ++ [v]
            existing -> [existing, v]
          end)

        _ ->
          acc
      end
    end)
  end

  def flatten_body_structure(nil), do: []

  def flatten_body_structure(root) when is_map(root) do
    do_flatten(root, "1")
  end

  defp do_flatten(%{"childNodes" => children}, path) when is_list(children) and children != [] do
    children
    |> Enum.with_index(1)
    |> Enum.flat_map(fn {child, idx} ->
      child_path =
        child["part"] || if(path == "1", do: Integer.to_string(idx), else: "#{path}.#{idx}")

      do_flatten(child, child_path)
    end)
  end

  defp do_flatten(node, path) do
    part_id = node["part"] || path
    disp = node["disposition"] && String.downcase(to_string(node["disposition"]))

    cid =
      case node["id"] do
        s when is_binary(s) -> s |> String.trim_leading("<") |> String.trim_trailing(">")
        _ -> nil
      end

    filename =
      get_in(node, ["dispositionParameters", "filename"]) || get_in(node, ["parameters", "name"])

    inline = disp == "inline" or (disp == nil and cid != nil)

    [
      %{
        "part" => part_id,
        "type" => String.downcase(to_string(node["type"] || "application/octet-stream")),
        "disposition" => disp,
        "filename" => filename,
        "contentId" => cid,
        "inline" => inline,
        "size" => node["size"] || 0
      }
    ]
  end

  def classify_text_part(part) when is_map(part) do
    if part["disposition"] == "attachment" or part["filename"] not in [nil, ""] do
      nil
    else
      case String.downcase(to_string(part["type"] || "")) do
        "text/plain" -> "text"
        "text/html" -> "html"
        _ -> nil
      end
    end
  end

  def attachment_part?(part) when is_map(part) do
    part["disposition"] == "attachment" or part["filename"] not in [nil, ""] or
      part["contentId"] not in [nil, ""]
  end

  def detect_has_attachments(root) do
    root
    |> flatten_body_structure()
    |> Enum.any?(fn p ->
      p["disposition"] == "attachment" or
        (p["filename"] not in [nil, ""] and p["disposition"] != "inline")
    end)
  end

  def normalize_folder(raw) when is_map(raw) do
    delim = raw["delimiter"] || "/"
    path = raw["path"] || raw["name"] || ""
    name = raw["name"] || path |> String.split(delim) |> List.last()

    base = %{
      "path" => path,
      "name" => name,
      "delimiter" => delim,
      "subscribed" => raw["subscribed"] == true
    }

    if raw["specialUse"], do: Map.put(base, "specialUse", raw["specialUse"]), else: base
  end
end

defmodule Molecule.Utilities.LinkPreview do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-link-preview`.
  Extracts OpenGraph/Twitter/HTML link previews with strict IPv4/IPv6/hostname
  SSRF blocking and relative URL resolution.
  """

  @default_ua "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)"
  @private_suffixes [".localhost", ".local", ".internal", ".intranet"]

  defmodule LinkPreviewError do
    defexception [:message, :code, :url]
  end

  def default_user_agent, do: @default_ua

  def private_ipv4?(ip) when is_binary(ip) do
    case String.split(ip, ".") do
      [sa, sb, sc, sd] ->
        with {a, ""} <- Integer.parse(sa),
             {b, ""} <- Integer.parse(sb),
             {c, ""} <- Integer.parse(sc),
             {d, ""} <- Integer.parse(sd),
             true <- Enum.all?([a, b, c, d], &(&1 in 0..255)) do
          a in [0, 10, 127] or
            (a == 100 and b in 64..127) or
            (a == 169 and b == 254) or
            (a == 172 and b in 16..31) or
            (a == 192 and b == 0) or
            (a == 192 and b == 168) or
            (a == 198 and b in 18..19) or
            a >= 224
        else
          _ -> true
        end

      _ ->
        true
    end
  end

  def private_ipv6?(ip) when is_binary(ip) do
    low = ip |> String.trim_leading("[") |> String.trim_trailing("]") |> String.downcase()

    cond do
      low in ["::1", "::"] ->
        true

      Regex.match?(~r/\Afe[89ab]/, low) ->
        true

      Regex.match?(~r/\Af[cd]/, low) ->
        true

      Regex.match?(~r/\A::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)\z/, low) ->
        [_, v4] = Regex.run(~r/\A::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)\z/, low)
        private_ipv4?(v4)

      Regex.match?(~r/\A::(?:ffff:)?(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})\z/, low) ->
        [_, hi_s, lo_s] =
          Regex.run(~r/\A::(?:ffff:)?(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})\z/, low)

        {hi, ""} = Integer.parse(hi_s, 16)
        {lo, ""} = Integer.parse(lo_s, 16)
        private_ipv4?("#{div(hi, 256)}.#{rem(hi, 256)}.#{div(lo, 256)}.#{rem(lo, 256)}")

      String.starts_with?(low, "::ffff:") ->
        true

      true ->
        false
    end
  end

  def private_host?(hostname) when is_binary(hostname) do
    h = hostname |> String.trim() |> String.trim_trailing(".") |> String.downcase()
    bare = h |> String.trim_leading("[") |> String.trim_trailing("]")

    cond do
      bare == "" or bare in ["localhost", "broadcasthost"] -> true
      Enum.any?(@private_suffixes, &String.ends_with?(bare, &1)) -> true
      String.contains?(bare, ":") -> private_ipv6?(bare)
      Regex.match?(~r/\A\d+\.\d+\.\d+\.\d+\z/, bare) -> private_ipv4?(bare)
      true -> false
    end
  end

  def private_host?(_), do: true

  def validate_url!(raw_url, allow_private \\ false) when is_binary(raw_url) do
    uri = URI.parse(raw_url)

    if uri.scheme == nil or uri.host in [nil, ""] do
      raise LinkPreviewError,
        code: "invalid-url",
        url: raw_url,
        message: "Invalid URL: #{raw_url}"
    end

    if uri.scheme not in ["http", "https"] do
      raise LinkPreviewError,
        code: "unsupported-protocol",
        url: raw_url,
        message: "Unsupported URL protocol: #{uri.scheme}:"
    end

    if not allow_private and private_host?(uri.host) do
      raise LinkPreviewError,
        code: "private-network-blocked",
        url: raw_url,
        message: "Refusing to fetch private/loopback host: #{uri.host}"
    end

    uri
  end

  def resolve_url(nil, _base), do: nil
  def resolve_url("", _base), do: nil

  def resolve_url(rel, base_url) when is_binary(rel) and is_binary(base_url) do
    URI.merge(base_url, rel) |> URI.to_string()
  rescue
    _ -> nil
  end

  def parse_html(html, final_url) when is_binary(html) do
    head =
      case String.split(html, ~r/<\/head>/i, parts: 2) do
        [h, _] -> h
        [all] -> String.slice(all, 0, 262_144)
      end

    metas = extract_metas(head)

    title_tag =
      case Regex.run(~r/<title[^>]*>(.*?)<\/title>/is, head) do
        [_, t] -> t |> decode_html() |> String.trim() |> non_empty()
        _ -> nil
      end

    title = metas["og:title"] || metas["twitter:title"] || title_tag
    description = metas["og:description"] || metas["twitter:description"] || metas["description"]

    raw_img =
      metas["og:image"] || metas["og:image:url"] || metas["og:image:secure_url"] ||
        metas["twitter:image"] || metas["twitter:image:src"]

    image = resolve_url(raw_img, final_url)
    host = URI.parse(final_url).host
    site_name = metas["og:site_name"] || host
    type = metas["og:type"] || "website"

    oembed_href =
      case Regex.run(
             ~r/<link[^>]+type=["']application\/json\+oembed["'][^>]+href=["']([^"']+)["']/i,
             head
           ) ||
             Regex.run(
               ~r/<link[^>]+href=["']([^"']+)["'][^>]+type=["']application\/json\+oembed["']/i,
               head
             ) do
        [_, href] -> resolve_url(decode_html(href), final_url)
        _ -> nil
      end

    %{"url" => final_url, "siteName" => site_name, "type" => type}
    |> put_if("title", title)
    |> put_if("description", description)
    |> put_if("image", image)
    |> put_if("oembedUrl", oembed_href)
  end

  defp extract_metas(head) do
    Regex.scan(~r/<meta\b([^>]+)>/i, head)
    |> Enum.reduce(%{}, fn [_, attrs], acc ->
      key =
        case Regex.run(~r/(?:property|name)\s*=\s*["']([^"']+)["']/i, attrs) do
          [_, k] -> String.downcase(String.trim(k))
          _ -> nil
        end

      val =
        case Regex.run(~r/content\s*=\s*["']([^"']*)["']/i, attrs) do
          [_, v] -> v |> decode_html() |> String.trim()
          _ -> nil
        end

      if (key && val not in [nil, ""]) and not Map.has_key?(acc, key),
        do: Map.put(acc, key, val),
        else: acc
    end)
  end

  defp decode_html(s) do
    s
    |> String.replace("&amp;", "&")
    |> String.replace("&lt;", "<")
    |> String.replace("&gt;", ">")
    |> String.replace("&quot;", "\"")
    |> String.replace("&#39;", "'")
    |> String.replace("&apos;", "'")
    |> String.replace("&nbsp;", " ")
  end

  defp non_empty(""), do: nil
  defp non_empty(s), do: s
  defp put_if(m, _k, nil), do: m
  defp put_if(m, k, v), do: Map.put(m, k, v)
end

defmodule Molecule.Utilities.OEmbed do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-oembed`.
  Matches built-in oEmbed providers (YouTube, Vimeo, Twitter/X, SoundCloud,
  Spotify, CodePen), discovers JSON oEmbed `<link>` endpoints, and sanitizes embed HTML.
  """

  @default_ua "Mozilla/5.0 (compatible; oEmbedBot/1.0)"
  @builtin_providers [
    %{
      name: "YouTube",
      pattern: ~r/\Ahttps?:\/\/(?:www\.)?youtube\.com\/(?:watch\?|embed\/|shorts\/|playlist\?)/i,
      endpoint: "https://www.youtube.com/oembed?format=json"
    },
    %{
      name: "YouTube",
      pattern: ~r/\Ahttps?:\/\/youtu\.be\//i,
      endpoint: "https://www.youtube.com/oembed?format=json"
    },
    %{
      name: "Vimeo",
      pattern: ~r/\Ahttps?:\/\/(?:www\.)?vimeo\.com\/(?:\d+|channels\/|groups\/)/i,
      endpoint: "https://vimeo.com/api/oembed.json"
    },
    %{
      name: "Twitter",
      pattern: ~r/\Ahttps?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/[^\/]+\/status\/\d+/i,
      endpoint: "https://publish.twitter.com/oembed?format=json"
    },
    %{
      name: "SoundCloud",
      pattern: ~r/\Ahttps?:\/\/(?:www\.)?soundcloud\.com\//i,
      endpoint: "https://soundcloud.com/oembed?format=json"
    },
    %{
      name: "Spotify",
      pattern:
        ~r/\Ahttps?:\/\/open\.spotify\.com\/(?:track|album|artist|playlist|episode|show)\//i,
      endpoint: "https://open.spotify.com/oembed"
    },
    %{
      name: "CodePen",
      pattern: ~r/\Ahttps?:\/\/codepen\.io\/[^\/]+\/(?:pen|details|full)\//i,
      endpoint: "https://codepen.io/api/oembed?format=json"
    }
  ]

  def default_user_agent, do: @default_ua
  def builtin_providers, do: @builtin_providers

  def find_provider(url, providers \\ @builtin_providers) when is_binary(url) do
    Enum.find(providers, &Regex.match?(&1.pattern, url))
  end

  def build_provider_endpoint(provider, target_url, max_width \\ nil, max_height \\ nil) do
    uri = URI.parse(provider.endpoint)
    existing = URI.decode_query(uri.query || "") |> Map.to_list()
    extra = [{"url", target_url}]
    extra = if max_width, do: extra ++ [{"maxwidth", to_string(max_width)}], else: extra
    extra = if max_height, do: extra ++ [{"maxheight", to_string(max_height)}], else: extra
    # Preserve existing params then append url/maxwidth/maxheight
    query = URI.encode_query(existing ++ extra)
    %{uri | query: query} |> URI.to_string()
  end

  def discover_oembed_url(html, base_url) when is_binary(html) do
    case Regex.run(
           ~r/<link[^>]+type=["']application\/json\+oembed["'][^>]+href=["']([^"']+)["']/i,
           html
         ) ||
           Regex.run(
             ~r/<link[^>]+href=["']([^"']+)["'][^>]+type=["']application\/json\+oembed["']/i,
             html
           ) do
      [_, href] -> Molecule.Utilities.LinkPreview.resolve_url(href, base_url)
      _ -> nil
    end
  end

  def sanitize_html(html) when is_binary(html) do
    html
    |> String.replace(~r/<script\b[^>]*>[\s\S]*?<\/script\s*>/i, "")
    |> String.replace(~r/<script\b[^>]*\/?>/i, "")
    |> String.replace(~r/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "")
    |> String.replace(~r/(href|src)\s*=\s*["']\s*javascript:[^"']*["']/i, ~s|\\1="about:blank"|)
  end
end

defmodule Molecule.Utilities.OpenApi do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-openapi`.
  Builds OpenAPI 3.1.0 documents, normalizes `:param` paths to `{param}`,
  converts route specs to operations, resolves local JSON Pointer `$ref`s,
  and validates request payloads against JSON Schema rules.
  """

  def normalize_path(path) when is_binary(path) do
    Regex.replace(~r/:([A-Za-z0-9_]+)/, path, "{\\1}")
  end

  def define_open_api(spec) when is_map(spec) do
    info = spec["info"] || %{}

    if not is_binary(info["title"]) or info["title"] == "" or not is_binary(info["version"]) or
         info["version"] == "" do
      raise ArgumentError, "defineOpenApi: info.title and info.version are required"
    end

    paths =
      (spec["paths"] || %{})
      |> Map.new(fn {k, v} -> {normalize_path(k), v} end)

    components =
      Map.merge(
        %{
          "schemas" => %{},
          "parameters" => %{},
          "responses" => %{},
          "requestBodies" => %{},
          "securitySchemes" => %{}
        },
        spec["components"] || %{}
      )

    spec
    |> Map.put("openapi", "3.1.0")
    |> Map.put("paths", paths)
    |> Map.put("components", components)
  end

  def add_route_to_doc(doc, route, operation) do
    path = normalize_path(route["path"])
    method = String.downcase(route["method"])
    existing = get_in(doc, ["paths", path]) || %{}
    put_in(doc, ["paths", path], Map.put(existing, method, operation))
  end

  def route_to_operation(route) when is_map(route) do
    req = route["request"] || %{}

    params =
      extract_params(req["params"], "path", true) ++
        extract_params(req["query"], "query", false) ++
        extract_params(req["headers"], "header", false)

    op = %{}
    op = if route["summary"], do: Map.put(op, "summary", route["summary"]), else: op
    op = if route["tags"], do: Map.put(op, "tags", route["tags"]), else: op
    op = if params != [], do: Map.put(op, "parameters", params), else: op

    op =
      if req["body"] do
        Map.put(op, "requestBody", %{
          "required" => true,
          "content" => %{"application/json" => %{"schema" => req["body"]}}
        })
      else
        op
      end

    responses =
      case route["response"] do
        nil ->
          %{"200" => %{"description" => "OK"}}

        m when is_map(m) and map_size(m) == 0 ->
          %{"200" => %{"description" => "OK"}}

        m when is_map(m) ->
          Map.new(m, fn {status, spec} ->
            s = to_string(status)

            if is_map(spec) and
                 (Map.has_key?(spec, "description") or Map.has_key?(spec, "content")) do
              {s, Map.put_new(spec, "description", "OK")}
            else
              {s,
               %{"description" => "OK", "content" => %{"application/json" => %{"schema" => spec}}}}
            end
          end)
      end

    Map.put(op, "responses", responses)
  end

  def resolve_ref(root, "#/" <> pointer) when is_map(root) do
    pointer
    |> String.split("/")
    |> Enum.map(fn seg -> seg |> String.replace("~1", "/") |> String.replace("~0", "~") end)
    |> Enum.reduce_while(root, fn seg, acc ->
      case acc do
        m when is_map(m) ->
          case Map.fetch(m, seg) do
            {:ok, v} -> {:cont, v}
            :error -> {:halt, nil}
          end

        _ ->
          {:halt, nil}
      end
    end)
  end

  def resolve_ref(_, _), do: nil

  def validate_request(operation, payload, root \\ nil)
      when is_map(operation) and is_map(payload) do
    errs = []

    errs =
      Enum.reduce(operation["parameters"] || [], errs, fn param, acc ->
        loc =
          case param["in"] do
            "path" -> "params"
            "query" -> "query"
            "header" -> "headers"
            other -> other
          end

        bag = payload[loc] || %{}
        name = param["name"]
        present = Map.has_key?(bag, name)

        cond do
          param["required"] == true and not present ->
            acc ++
              [%{"in" => loc, "path" => name, "message" => "required", "code" => "invalid_type"}]

          present and is_map(param["schema"]) ->
            acc ++ validate_schema(param["schema"], bag[name], loc, name, root)

          true ->
            acc
        end
      end)

    body_schema = get_in(operation, ["requestBody", "content", "application/json", "schema"])

    errs =
      if is_map(body_schema) do
        errs ++ validate_schema(body_schema, payload["body"], "body", "", root)
      else
        errs
      end

    if errs == [] do
      %{"success" => true, "data" => payload}
    else
      %{"success" => false, "errors" => errs}
    end
  end

  defp extract_params(nil, _loc, _force_req), do: []

  defp extract_params(schema, loc, force_req) when is_map(schema) do
    props = schema["properties"] || %{}
    req_set = MapSet.new(schema["required"] || [])

    props
    |> Enum.sort_by(&elem(&1, 0))
    |> Enum.map(fn {name, prop_schema} ->
      %{
        "name" => name,
        "in" => loc,
        "required" => force_req or MapSet.member?(req_set, name),
        "schema" => prop_schema
      }
    end)
  end

  defp validate_schema(%{"$ref" => ref}, val, loc, path, root) do
    case resolve_ref(root || %{}, ref) do
      nil ->
        [
          %{
            "in" => loc,
            "path" => path,
            "code" => "unresolved_ref",
            "message" => "unresolvable $ref: #{ref}"
          }
        ]

      target ->
        validate_schema(target, val, loc, path, root)
    end
  end

  defp validate_schema(schema, val, loc, path, root) when is_map(schema) do
    errs = []

    errs =
      case schema["const"] do
        nil ->
          errs

        expected ->
          if val == expected,
            do: errs,
            else:
              errs ++
                [issue(loc, path, "invalid_literal", "expected const #{Jason.encode!(expected)}")]
      end

    errs =
      case schema["enum"] do
        list when is_list(list) ->
          if val in list,
            do: errs,
            else:
              errs ++
                [
                  issue(
                    loc,
                    path,
                    "invalid_enum_value",
                    "expected one of #{Enum.map_join(list, ", ", &to_string/1)}"
                  )
                ]

        _ ->
          errs
      end

    errs =
      case schema["type"] do
        nil ->
          errs

        t ->
          if matches_type?(t, val),
            do: errs,
            else: errs ++ [issue(loc, path, "invalid_type", "expected type #{t}")]
      end

    errs =
      if is_binary(val) do
        errs
        |> maybe_err(
          is_integer(schema["minLength"]) and String.length(val) < schema["minLength"],
          loc,
          path,
          "too_small",
          "string shorter than #{schema["minLength"]}"
        )
        |> maybe_err(
          is_integer(schema["maxLength"]) and String.length(val) > schema["maxLength"],
          loc,
          path,
          "too_big",
          "string longer than #{schema["maxLength"]}"
        )
        |> maybe_err(
          is_binary(schema["pattern"]) and
            not Regex.match?(Regex.compile!(schema["pattern"]), val),
          loc,
          path,
          "invalid_string",
          "does not match pattern #{schema["pattern"]}"
        )
      else
        errs
      end

    errs =
      if is_number(val) do
        errs
        |> maybe_err(
          is_number(schema["minimum"]) and val < schema["minimum"],
          loc,
          path,
          "too_small",
          "value < minimum #{schema["minimum"]}"
        )
        |> maybe_err(
          is_number(schema["maximum"]) and val > schema["maximum"],
          loc,
          path,
          "too_big",
          "value > maximum #{schema["maximum"]}"
        )
      else
        errs
      end

    errs =
      if is_map(val) do
        req_errs =
          (schema["required"] || [])
          |> Enum.reject(&Map.has_key?(val, &1))
          |> Enum.map(&issue(loc, join_path(path, &1), "invalid_type", "required"))

        props = schema["properties"] || %{}

        prop_errs =
          Enum.flat_map(props, fn {k, ps} ->
            if Map.has_key?(val, k),
              do: validate_schema(ps, val[k], loc, join_path(path, k), root),
              else: []
          end)

        addl_errs =
          if schema["additionalProperties"] == false do
            val
            |> Map.keys()
            |> Enum.reject(&Map.has_key?(props, &1))
            |> Enum.map(
              &issue(loc, join_path(path, &1), "unrecognized_keys", "unexpected property")
            )
          else
            []
          end

        errs ++ req_errs ++ prop_errs ++ addl_errs
      else
        errs
      end

    errs =
      if is_list(val) and is_map(schema["items"]) do
        item_errs =
          val
          |> Enum.with_index()
          |> Enum.flat_map(fn {item, idx} ->
            validate_schema(
              schema["items"],
              item,
              loc,
              join_path(path, Integer.to_string(idx)),
              root
            )
          end)

        errs ++ item_errs
      else
        errs
      end

    errs =
      if is_list(schema["allOf"]) do
        errs ++ Enum.flat_map(schema["allOf"], &validate_schema(&1, val, loc, path, root))
      else
        errs
      end

    errs =
      if is_list(schema["anyOf"]) do
        if Enum.any?(schema["anyOf"], &(validate_schema(&1, val, loc, path, root) == [])),
          do: errs,
          else:
            errs ++ [issue(loc, path, "invalid_union", "value did not match any anyOf branch")]
      else
        errs
      end

    if is_list(schema["oneOf"]) do
      matches = Enum.count(schema["oneOf"], &(validate_schema(&1, val, loc, path, root) == []))

      if matches == 1,
        do: errs,
        else:
          errs ++
            [
              issue(
                loc,
                path,
                "invalid_union",
                "value matched #{matches} oneOf branches (expected exactly 1)"
              )
            ]
    else
      errs
    end
  end

  defp matches_type?("string", v), do: is_binary(v)
  defp matches_type?("integer", v), do: is_integer(v)
  defp matches_type?("number", v), do: is_number(v)
  defp matches_type?("boolean", v), do: is_boolean(v)
  defp matches_type?("null", v), do: v == nil
  defp matches_type?("array", v), do: is_list(v)
  defp matches_type?("object", v), do: is_map(v)
  defp matches_type?(_, _), do: true

  defp issue(loc, path, code, msg),
    do: %{"in" => loc, "path" => path, "code" => code, "message" => msg}

  defp maybe_err(errs, true, loc, path, code, msg), do: errs ++ [issue(loc, path, code, msg)]
  defp maybe_err(errs, false, _, _, _, _), do: errs
  defp join_path("", seg), do: seg
  defp join_path(base, seg), do: "#{base}.#{seg}"
end
