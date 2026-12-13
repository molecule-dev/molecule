defmodule Molecule.Database.UnsupportedSqlFeatureError do
  defexception [:message, :feature, :dialect]
end

defmodule Molecule.Database.Dialects do
  @moduledoc """
  Dialect-specific configuration, SSL derivation, SQL placeholder conversion,
  DDL translation, and file-based SQL migration runners for PostgreSQL, MySQL, and SQLite.
  """
  require Logger
  alias Molecule.Database.UnsupportedSqlFeatureError

  @capabilities %{
    postgresql: MapSet.new(["fk-referential-action", "partial-index", "unique-partial-index"]),
    sqlite: MapSet.new(["fk-referential-action", "partial-index", "unique-partial-index"]),
    mysql: MapSet.new(["fk-referential-action"])
  }

  @pg_idempotent_codes MapSet.new(~w(42P07 42701 42710 42P06 42P04 42723 42P16))

  def sql_capabilities(dialect) when dialect in [:postgresql, :mysql, :sqlite],
    do: Map.fetch!(@capabilities, dialect)

  def sql_capabilities(Molecule.Database.PostgreSQL), do: sql_capabilities(:postgresql)
  def sql_capabilities(Molecule.Database.MySQL), do: sql_capabilities(:mysql)
  def sql_capabilities(Molecule.Database.SQLite), do: sql_capabilities(:sqlite)

  # --- Config & SSL derivation ---

  def is_local_url?(nil), do: false

  def is_local_url?(url) when is_binary(url) do
    uri = URI.parse(url)
    host = String.downcase(uri.host || "")
    host in ["", "localhost", "127.0.0.1", "::1"] or String.ends_with?(host, ".local")
  end

  def require_pg_config(opts \\ []) do
    url = opts[:url] || System.get_env("DATABASE_URL")
    host = opts[:hostname] || opts[:host] || System.get_env("PGHOST")
    db = opts[:database] || System.get_env("PGDATABASE")

    if blank?(url) and (blank?(host) or blank?(db)) do
      raise Molecule.Hosted.Error,
        message:
          "PostgreSQL database is not configured. Set DATABASE_URL or PGHOST and PGDATABASE.",
        status_code: 503,
        error_key: "database.error.notConfigured"
    end

    %{url: url, hostname: host, database: db, ssl: derive_pg_ssl(url, opts)}
  end

  def derive_pg_ssl(url, opts \\ []) do
    cond do
      Keyword.has_key?(opts, :ssl) ->
        opts[:ssl]

      is_local_url?(url) ->
        false

      true ->
        uri = if is_binary(url), do: URI.parse(url), else: %URI{}
        params = URI.decode_query(uri.query || "")
        sslmode = String.downcase(params["sslmode"] || "")
        reject_env = String.downcase(System.get_env("DATABASE_SSL_REJECT_UNAUTHORIZED") || "")
        ca_path = opts[:ca_file] || System.get_env("PGSSLROOTCERT")

        cond do
          sslmode == "disable" ->
            false

          sslmode == "no-verify" or reject_env in ["0", "false", "no"] ->
            warn_once(:pg_ssl_no_verify, "PostgreSQL TLS certificate verification is disabled.")
            [verify: :verify_none]

          not blank?(ca_path) and File.regular?(ca_path) ->
            [verify: :verify_peer, cacertfile: ca_path]

          true ->
            [verify: :verify_peer]
        end
    end
  end

  def require_mysql_config(opts \\ []) do
    url = opts[:url] || System.get_env("MYSQL_URL")
    db = opts[:database] || System.get_env("MYSQL_DATABASE")

    if blank?(url) and blank?(db) do
      raise Molecule.Hosted.Error,
        message: "MySQL database is not configured. Set MYSQL_URL or MYSQL_DATABASE.",
        status_code: 503,
        error_key: "database.error.notConfigured"
    end

    %{url: url, database: db}
  end

  def configured_sqlite_path(opts \\ []) do
    raw = opts[:database] || opts[:path] || System.get_env("SQLITE_PATH")
    path = if blank?(raw), do: "./data/app.db", else: raw

    if path != ":memory:" and not String.starts_with?(path, "file:") do
      dir = Path.dirname(path)
      if dir not in ["", "."], do: File.mkdir_p!(dir)
    end

    path
  end

  # --- SQL Placeholder Conversion & Masking ---

  @doc """
  Replaces unquoted `?` placeholders with sequential `$1, $2, ...` for PostgreSQL,
  preserving `?` inside string literals, quoted identifiers, and SQL comments.
  """
  def qmarks_to_dollars(sql) when is_binary(sql) do
    {parts, _idx} = scan_qmarks(sql, 1, [])
    IO.iodata_to_binary(Enum.reverse(parts))
  end

  defp scan_qmarks(<<>>, idx, acc), do: {acc, idx}

  # Single-quoted string literal (SQL '' escape + optional backslash)
  defp scan_qmarks(<<"'", rest::binary>>, idx, acc) do
    {lit, tail} = take_quoted(rest, ?', ["'"])
    scan_qmarks(tail, idx, [lit | acc])
  end

  # Double-quoted identifier
  defp scan_qmarks(<<"\"", rest::binary>>, idx, acc) do
    {lit, tail} = take_quoted(rest, ?", ["\""])
    scan_qmarks(tail, idx, [lit | acc])
  end

  # Backtick identifier
  defp scan_qmarks(<<"`", rest::binary>>, idx, acc) do
    {lit, tail} = take_quoted(rest, ?`, ["`"])
    scan_qmarks(tail, idx, [lit | acc])
  end

  # Line comment
  defp scan_qmarks(<<"--", rest::binary>>, idx, acc) do
    case :binary.split(rest, "\n") do
      [comment, tail] -> scan_qmarks(tail, idx, ["\n", comment, "--" | acc])
      [comment] -> {[comment, "--" | acc], idx}
    end
  end

  # Block comment
  defp scan_qmarks(<<"/*", rest::binary>>, idx, acc) do
    case :binary.split(rest, "*/") do
      [comment, tail] -> scan_qmarks(tail, idx, ["*/", comment, "/*" | acc])
      [comment] -> {[comment, "/*" | acc], idx}
    end
  end

  defp scan_qmarks(<<"?", rest::binary>>, idx, acc) do
    scan_qmarks(rest, idx + 1, ["$#{idx}" | acc])
  end

  defp scan_qmarks(<<c::utf8, rest::binary>>, idx, acc) do
    scan_qmarks(rest, idx, [<<c::utf8>> | acc])
  end

  @doc """
  Converts PostgreSQL-style `$1, $2, ...` placeholders into `?` placeholders with
  positional argument reordering, strict arity/index checks, and SQL string/comment masking.
  Supports `dialect: :mysql | :sqlite` (and MySQL `??` identifier escaping).
  """
  def convert_placeholders(sql, params, opts \\ []) when is_binary(sql) and is_list(params) do
    dialect = Keyword.get(opts, :dialect, :sqlite)
    backslash_escapes = dialect == :mysql and not Keyword.get(opts, :no_backslash_escapes, false)
    ansi_quotes = dialect != :mysql or Keyword.get(opts, :ansi_quotes, false)

    {out_rev, indices_rev} =
      scan_dollars(sql, dialect, backslash_escapes, ansi_quotes, [], [])

    indices = Enum.reverse(indices_rev)
    converted = IO.iodata_to_binary(Enum.reverse(out_rev))
    param_count = length(params)

    if indices == [] do
      {converted, params}
    else
      max_idx = Enum.max(indices)

      if max_idx > param_count do
        raise ArgumentError,
              "SQL placeholder $#{max_idx} exceeds supplied parameter count (#{param_count})"
      end

      reordered = Enum.map(indices, fn i -> Enum.at(params, i - 1) end)
      {converted, reordered}
    end
  end

  defp scan_dollars(<<>>, _d, _bs, _aq, out, idx), do: {out, idx}

  # Single-quoted literal
  defp scan_dollars(<<"'", rest::binary>>, d, bs, aq, out, idx) do
    {lit, tail} = take_quoted_bs(rest, ?', bs, ["'"])
    scan_dollars(tail, d, bs, aq, [lit | out], idx)
  end

  # Double-quoted identifier (or string in MySQL without ANSI_QUOTES)
  defp scan_dollars(<<"\"", rest::binary>>, d, bs, aq, out, idx) do
    {lit, tail} = take_quoted_bs(rest, ?", bs and not aq, ["\""])
    scan_dollars(tail, d, bs, aq, [lit | out], idx)
  end

  # Backtick identifier
  defp scan_dollars(<<"`", rest::binary>>, d, bs, aq, out, idx) do
    {lit, tail} = take_quoted(rest, ?`, ["`"])
    scan_dollars(tail, d, bs, aq, [lit | out], idx)
  end

  # Line comment
  defp scan_dollars(<<"--", rest::binary>>, d, bs, aq, out, idx) do
    case :binary.split(rest, "\n") do
      [comment, tail] -> scan_dollars(tail, d, bs, aq, ["\n", comment, "--" | out], idx)
      [comment] -> {[comment, "--" | out], idx}
    end
  end

  # MySQL conditional comment /*!50000 ... */ — preserve body for scanning
  defp scan_dollars(<<"/*!", rest::binary>>, :mysql, bs, aq, out, idx) do
    scan_dollars(rest, :mysql, bs, aq, ["/*!" | out], idx)
  end

  # Standard block comment
  defp scan_dollars(<<"/*", rest::binary>>, d, bs, aq, out, idx) do
    case :binary.split(rest, "*/") do
      [comment, tail] -> scan_dollars(tail, d, bs, aq, ["*/", comment, "/*" | out], idx)
      [comment] -> {[comment, "/*" | out], idx}
    end
  end

  # MySQL ?? literal
  defp scan_dollars(<<"??", rest::binary>>, :mysql, bs, aq, out, idx) do
    scan_dollars(rest, :mysql, bs, aq, ["??" | out], idx)
  end

  # $N placeholder
  defp scan_dollars(<<"$", c, rest::binary>>, d, bs, aq, out, idx) when c in ?1..?9 do
    {digits, tail} = take_digits(rest, [c])
    n = digits |> Enum.reverse() |> List.to_string() |> String.to_integer()
    scan_dollars(tail, d, bs, aq, ["?" | out], [n | idx])
  end

  defp scan_dollars(<<"$0", rest::binary>>, _d, _bs, _aq, _out, _idx) do
    raise ArgumentError,
          "Invalid SQL placeholder $0 (1-based indexing required): #{String.slice(rest, 0, 20)}"
  end

  defp scan_dollars(<<c::utf8, rest::binary>>, d, bs, aq, out, idx) do
    scan_dollars(rest, d, bs, aq, [<<c::utf8>> | out], idx)
  end

  defp take_digits(<<c, rest::binary>>, acc) when c in ?0..?9, do: take_digits(rest, [c | acc])
  defp take_digits(rest, acc), do: {acc, rest}

  defp take_quoted(<<>>, _q, acc), do: {Enum.reverse(acc), <<>>}

  defp take_quoted(<<q, q, rest::binary>>, q, acc),
    do: take_quoted(rest, q, [<<q, q>> | acc])

  defp take_quoted(<<q, rest::binary>>, q, acc),
    do: {Enum.reverse([<<q>> | acc]), rest}

  defp take_quoted(<<c::utf8, rest::binary>>, q, acc),
    do: take_quoted(rest, q, [<<c::utf8>> | acc])

  defp take_quoted_bs(<<>>, _q, _bs, acc), do: {Enum.reverse(acc), <<>>}

  defp take_quoted_bs(<<"\\", c::utf8, rest::binary>>, q, true, acc),
    do: take_quoted_bs(rest, q, true, [<<c::utf8>>, "\\" | acc])

  defp take_quoted_bs(<<q, q, rest::binary>>, q, bs, acc),
    do: take_quoted_bs(rest, q, bs, [<<q, q>> | acc])

  defp take_quoted_bs(<<q, rest::binary>>, q, _bs, acc),
    do: {Enum.reverse([<<q>> | acc]), rest}

  defp take_quoted_bs(<<c::utf8, rest::binary>>, q, bs, acc),
    do: take_quoted_bs(rest, q, bs, [<<c::utf8>> | acc])

  # --- Parameter coercion ---

  def coerce_param(:sqlite, true), do: 1
  def coerce_param(:sqlite, false), do: 0
  def coerce_param(:sqlite, %DateTime{} = dt), do: DateTime.to_iso8601(dt)
  def coerce_param(:sqlite, %NaiveDateTime{} = dt), do: NaiveDateTime.to_iso8601(dt)
  def coerce_param(:sqlite, v) when is_map(v) or is_list(v), do: Jason.encode!(v)
  def coerce_param(:sqlite, v), do: v

  def coerce_param(:mysql, %DateTime{} = dt) do
    dt
    |> DateTime.shift_zone!("Etc/UTC")
    |> Calendar.strftime("%Y-%m-%d %H:%M:%S.%f")
    |> String.slice(0, 23)
  end

  def coerce_param(:mysql, %NaiveDateTime{} = dt) do
    dt |> Calendar.strftime("%Y-%m-%d %H:%M:%S.%f") |> String.slice(0, 23)
  end

  def coerce_param(:mysql, v) when is_map(v) or is_list(v), do: Jason.encode!(v)
  def coerce_param(:mysql, v), do: v

  def coerce_param(:postgresql, v), do: v

  # --- Statement splitting & DDL Translation ---

  def split_statements(sql) when is_binary(sql) do
    do_split(sql, [], [])
    |> Enum.map(&String.trim/1)
    |> Enum.reject(&(&1 == ""))
  end

  defp do_split(<<>>, cur, acc) do
    Enum.reverse([IO.iodata_to_binary(Enum.reverse(cur)) | acc])
  end

  defp do_split(<<"'", rest::binary>>, cur, acc) do
    {lit, tail} = take_quoted(rest, ?', ["'"])
    do_split(tail, [lit | cur], acc)
  end

  defp do_split(<<"\"", rest::binary>>, cur, acc) do
    {lit, tail} = take_quoted(rest, ?", ["\""])
    do_split(tail, [lit | cur], acc)
  end

  defp do_split(<<"--", rest::binary>>, cur, acc) do
    case :binary.split(rest, "\n") do
      [_comment, tail] -> do_split(tail, ["\n" | cur], acc)
      [_comment] -> do_split(<<>>, cur, acc)
    end
  end

  defp do_split(<<"/*", rest::binary>>, cur, acc) do
    case :binary.split(rest, "*/") do
      [_comment, tail] -> do_split(tail, [" " | cur], acc)
      [_comment] -> do_split(<<>>, cur, acc)
    end
  end

  defp do_split(<<";", rest::binary>>, cur, acc) do
    stmt = IO.iodata_to_binary(Enum.reverse(cur))
    do_split(rest, [], [stmt | acc])
  end

  defp do_split(<<c::utf8, rest::binary>>, cur, acc) do
    do_split(rest, [<<c::utf8>> | cur], acc)
  end

  def translate_ddl_to_mysql(sql) when is_binary(sql) do
    sql
    |> split_statements()
    |> Enum.flat_map(&translate_mysql_statement/1)
  end

  defp translate_mysql_statement(stmt) do
    if Regex.match?(~r/\ACREATE\s+UNIQUE\s+INDEX\b[\s\S]+\bWHERE\b/i, stmt) do
      raise UnsupportedSqlFeatureError,
        feature: "unique-partial-index",
        dialect: :mysql,
        message:
          "MySQL does not support unique partial indexes (CREATE UNIQUE INDEX ... WHERE ...)"
    end

    cond do
      # Drop non-unique partial indexes (MySQL lacks partial indexes)
      Regex.match?(~r/\ACREATE\s+INDEX\b[\s\S]+\bWHERE\b/i, stmt) ->
        []

      # Drop functional/expression indexes (e.g., LOWER(...) or CAST(...))
      Regex.match?(~r/\ACREATE\s+(?:UNIQUE\s+)?INDEX\b[^()]+\([^)]*\(/i, stmt) ->
        []

      true ->
        translated =
          stmt
          |> String.replace(~r/::[a-zA-Z0-9_\[\]\s]+/, "")
          |> String.replace(~r/\bUSING\s+(?:BTREE|GIN|GIST|HASH|BRIN)\b/i, "")
          |> String.replace(~r/\bTIMESTAMPTZ\b/i, "DATETIME(3)")
          |> String.replace(~r/\bTIMESTAMP\s+WITH\s+TIME\s+ZONE\b/i, "DATETIME(3)")
          |> String.replace(~r/\bUUID\b/i, "CHAR(36)")
          |> String.replace(~r/\bJSONB\b/i, "JSON")
          |> String.replace(~r/\bDOUBLE\s+PRECISION\b/i, "DOUBLE")
          |> String.replace(~r/\bBOOLEAN\b/i, "TINYINT(1)")
          |> String.replace(~r/\bDEFAULT\s+gen_random_uuid\(\)/i, "DEFAULT (UUID())")
          |> String.replace(~r/\bDEFAULT\s+now\(\)/i, "DEFAULT CURRENT_TIMESTAMP(3)")
          |> String.replace(~r/\bDEFAULT\s+current_timestamp\b/i, "DEFAULT CURRENT_TIMESTAMP(3)")
          |> String.replace(~r/\bDEFAULT\s+'([^']*)'/i, fn match ->
            # Keep standard defaults; MySQL 8 supports defaults on VARCHAR/INT
            match
          end)
          |> String.replace("\"", "`")

        [String.trim(translated)]
    end
  end

  def translate_ddl_to_sqlite(sql) when is_binary(sql) do
    sql
    |> split_statements()
    |> Enum.map(&translate_sqlite_statement/1)
    |> Enum.reject(&(&1 == ""))
  end

  defp translate_sqlite_statement(stmt) do
    stmt
    |> String.replace(~r/::[a-zA-Z0-9_\[\]]+/, "")
    |> String.replace(~r/\bUSING\s+(?:BTREE|GIN|GIST|HASH|BRIN)\b/i, "")
    |> String.replace(~r/\bDEFAULT\s+gen_random_uuid\(\)/i, "")
    |> String.replace(
      ~r/\bDEFAULT\s+(?:now\(\)|current_timestamp\b)/i,
      "DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))"
    )
    |> String.replace(~r/\bTIMESTAMPTZ\b/i, "TEXT")
    |> String.replace(~r/\bTIMESTAMP\s+WITH\s+TIME\s+ZONE\b/i, "TEXT")
    |> String.replace(~r/\bUUID\b/i, "TEXT")
    |> String.replace(~r/\bJSONB\b/i, "TEXT")
    |> String.replace(~r/\bADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\b/i, "ADD COLUMN")
    |> String.replace(~r/\bDROP\s+COLUMN\s+IF\s+EXISTS\b/i, "DROP COLUMN")
    |> String.trim()
  end

  # --- File-Based SQL Migrator ---

  def create_migrator(dialect, repo, opts \\ []) when dialect in [:postgresql, :mysql, :sqlite] do
    fn path, run_opts ->
      fn ->
        run_file_migrations(dialect, repo, path, Keyword.merge(opts, normalize_opts(run_opts)))
      end
    end
  end

  def run_file_migrations(dialect, repo, dir, opts \\ []) do
    namespace = Keyword.get(opts, :namespace, "default")
    ensure_ledger_table(dialect, repo)

    files =
      dir
      |> Path.join("*.sql")
      |> Path.wildcard()
      |> Enum.sort()

    applied = applied_migrations(dialect, repo, namespace)

    try do
      Enum.reduce(files, [], fn file, executed ->
        name = Path.basename(file)

        if MapSet.member?(applied, name) do
          executed
        else
          sql = File.read!(file)
          stmts = translate_for_dialect(dialect, sql)

          for stmt <- stmts do
            execute_ddl(dialect, repo, stmt)
          end

          record_migration(dialect, repo, namespace, name)
          [name | executed]
        end
      end)
      |> Enum.reverse()
    rescue
      e ->
        Molecule.Analytics.track_bond_failure(%{
          bond: "database-#{dialect}",
          operation: "migrate",
          error: %{name: inspect(e.__struct__), message: Exception.message(e)}
        })

        reraise e, __STACKTRACE__
    end
  end

  defp translate_for_dialect(:postgresql, sql), do: split_statements(sql)
  defp translate_for_dialect(:mysql, sql), do: translate_ddl_to_mysql(sql)
  defp translate_for_dialect(:sqlite, sql), do: translate_ddl_to_sqlite(sql)

  defp ensure_ledger_table(:mysql, repo) do
    repo.query!(
      "CREATE TABLE IF NOT EXISTS `_molecule_migrations` (`namespace` VARCHAR(128) NOT NULL, `name` VARCHAR(255) NOT NULL, `applied_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (`namespace`, `name`))"
    )
  end

  defp ensure_ledger_table(:sqlite, repo) do
    repo.query!(
      "CREATE TABLE IF NOT EXISTS \"_molecule_migrations\" (\"namespace\" TEXT NOT NULL, \"name\" TEXT NOT NULL, \"applied_at\" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY (\"namespace\", \"name\"))"
    )
  end

  defp ensure_ledger_table(:postgresql, repo) do
    repo.query!(
      "CREATE TABLE IF NOT EXISTS \"_molecule_migrations\" (\"namespace\" TEXT NOT NULL, \"name\" TEXT NOT NULL, \"applied_at\" TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (\"namespace\", \"name\"))"
    )
  end

  defp applied_migrations(:postgresql, repo, namespace) do
    res =
      repo.query!("SELECT \"name\" FROM \"_molecule_migrations\" WHERE \"namespace\" = $1", [
        namespace
      ])

    MapSet.new(res.rows || [], fn [name] -> name end)
  end

  defp applied_migrations(:mysql, repo, namespace) do
    res =
      repo.query!("SELECT `name` FROM `_molecule_migrations` WHERE `namespace` = ?", [namespace])

    MapSet.new(res.rows || [], fn [name] -> name end)
  end

  defp applied_migrations(:sqlite, repo, namespace) do
    res =
      repo.query!("SELECT \"name\" FROM \"_molecule_migrations\" WHERE \"namespace\" = ?", [
        namespace
      ])

    MapSet.new(res.rows || [], fn [name] -> name end)
  end

  defp record_migration(:postgresql, repo, namespace, name) do
    repo.query!(
      "INSERT INTO \"_molecule_migrations\" (\"namespace\", \"name\") VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [namespace, name]
    )
  end

  defp record_migration(:mysql, repo, namespace, name) do
    repo.query!(
      "INSERT IGNORE INTO `_molecule_migrations` (`namespace`, `name`) VALUES (?, ?)",
      [namespace, name]
    )
  end

  defp record_migration(:sqlite, repo, namespace, name) do
    repo.query!(
      "INSERT OR IGNORE INTO \"_molecule_migrations\" (\"namespace\", \"name\") VALUES (?, ?)",
      [namespace, name]
    )
  end

  defp execute_ddl(:postgresql, repo, stmt) do
    case repo.query(stmt, []) do
      {:ok, _} ->
        :ok

      {:error, %{postgres: %{code: code}}} ->
        if MapSet.member?(@pg_idempotent_codes, to_string(code)),
          do: :ok,
          else: repo.query!(stmt, [])

      {:error, err} ->
        raise err
    end
  end

  defp execute_ddl(:sqlite, repo, stmt) do
    case repo.query(stmt, []) do
      {:ok, _} ->
        :ok

      {:error, %{message: msg}} ->
        if String.contains?(msg, "duplicate column name") or
             String.contains?(msg, "already exists") do
          :ok
        else
          raise RuntimeError, msg
        end

      {:error, err} ->
        raise err
    end
  end

  defp execute_ddl(:mysql, repo, stmt) do
    case repo.query(stmt, []) do
      {:ok, _} ->
        :ok

      {:error, %{mysql: %{code: code}}} when code in [1050, 1060, 1061] ->
        :ok

      {:error, err} ->
        raise err
    end
  end

  defp normalize_opts(nil), do: []
  defp normalize_opts(opts) when is_list(opts), do: opts

  defp normalize_opts(opts) when is_map(opts) do
    Enum.map(opts, fn
      {k, v} when is_atom(k) -> {k, v}
      {"namespace", v} -> {:namespace, v}
      {k, v} -> {String.to_atom(k), v}
    end)
  end

  defp blank?(v), do: v in [nil, ""]

  defp warn_once(key, msg) do
    if :persistent_term.get({__MODULE__, key}, false) == false do
      :persistent_term.put({__MODULE__, key}, true)
      Logger.warning(msg)
    end
  end
end
