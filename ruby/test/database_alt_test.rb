# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'time'
require 'tmpdir'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/database'
require_relative '../lib/molecule/logger'
require_relative '../lib/molecule/providers/database_alt/d1'
require_relative '../lib/molecule/providers/database_alt/duckdb'
require_relative '../lib/molecule/providers/database_alt/motherduck'
require_relative '../lib/molecule/providers/database_alt/pglite'
require_relative '../lib/molecule/providers/database_alt/remote'

# Fake D1 database binding recording prepared SQL statements and bound values.
class FakeD1Database
  attr_reader :calls

  def initialize(rows: [], meta: nil, error: nil)
    @rows = rows
    @meta = meta
    @error = error
    @calls = []
  end

  def prepare(sql)
    raise @error if @error&.frozen?

    FakeD1Statement.new(sql, @rows, @meta, @error, @calls)
  end
end

# Fake D1 prepared statement double.
class FakeD1Statement
  def initialize(sql, rows, meta, error, calls)
    @call = { sql:, values: [] }
    @rows = rows
    @meta = meta
    @error = error
    @calls = calls
  end

  def bind(*values)
    @call[:values] = values
    self
  end

  def all
    raise @error if @error

    @calls << @call
    { results: @rows, meta: @meta }
  end
end

# Fake DuckDB / PGlite pool double recording SQL calls for DataStore parity checks.
class FakeAltSqlPool
  attr_reader :calls

  def initialize(&handler)
    @calls = []
    @handler = handler
  end

  def query(sql, values = nil)
    @calls << { sql:, values: }
    @handler.call(sql, values)
  end
end

# Fake better-sqlite3 database double matching database_alt.mjs.
class FakeRemoteSqliteDb
  def prepare(sql) = FakeRemoteSqliteStmt.new(sql)
  def close = nil
end

# Fake better-sqlite3 prepared statement double.
class FakeRemoteSqliteStmt
  def initialize(sql) = @sql = sql
  def reader? = true
  alias reader reader?

  def columns
    return [{ name: 'name', type: 'TEXT' }] if @sql.include?('AND name = ?')
    return [{ name: 'name' }, { name: 'type' }] if @sql.include?('sqlite_master')
    return [{ name: 'id', type: 'INTEGER' }] if @sql.include?('SELECT id FROM users')

    []
  end

  def all(*params)
    return params.first == 'users' ? [{ 'name' => 'users' }] : [] if @sql.include?('AND name = ?')
    return master_rows if @sql.include?('sqlite_master')
    return pragma_rows if @sql.start_with?('PRAGMA ')

    [{ 'id' => 1 }, { 'id' => 2 }, { 'id' => 3 }]
  end

  private

  def master_rows
    [{ 'name' => 'sqlite_sequence', 'type' => 'table' },
     { 'name' => 'users', 'type' => 'table' },
     { 'name' => 'active_users', 'type' => 'view' }]
  end

  def pragma_rows
    return table_info_rows if @sql.include?('table_info')
    return [{ 'name' => 'idx_email', 'unique' => 1 }] if @sql.include?('index_list')
    return [{ 'name' => 'email' }] if @sql.include?('index_info')

    [{ 'id' => 0, 'table' => 'orgs', 'from' => 'org_id', 'to' => 'id' }]
  end

  def table_info_rows
    [{ 'name' => 'id', 'type' => 'INTEGER', 'notnull' => 1, 'pk' => 1, 'dflt_value' => nil },
     { 'name' => 'email', 'type' => 'TEXT', 'notnull' => 0, 'pk' => 0, 'dflt_value' => "''" }]
  end
end

# Parity checks for @molecule/api-database-d1.
module D1ParityChecks
  D1 = Molecule::Providers::DatabaseAlt::D1

  def verify_d1(ref)
    assert_equal ref[:sqlCapabilities], norm(D1.sql_capabilities)
    missing_err = capture_msg { D1.create_pool(database: nil) }
    assert_equal ref[:missingBinding], missing_err
    verify_d1_queries(ref)
    verify_d1_errors(ref)
    verify_d1_store(ref)
  end

  private

  def verify_d1_queries(ref)
    f1 = FakeD1Database.new(rows: [{ 'answer' => 42 }], meta: { changes: 1 })
    p1 = D1.create_pool(database: f1)
    q1 = p1.query("INSERT INTO t VALUES ('$2?', $1, $2, $3) /* $9 */ RETURNING id AS [name$1]", [42, true, { k: 1 }])
    assert_equal ref[:q1], norm(q1)
    assert_equal ref[:q1Calls], norm(f1.calls)
    verify_d1_counts(ref)
    verify_d1_tx(ref, p1)
  end

  def verify_d1_counts(ref)
    f2 = FakeD1Database.new(rows: [{ 'n' => 1 }, { 'n' => 2 }], meta: { changes: 0 })
    assert_equal ref[:q2], norm(D1.create_pool(database: f2).query('SELECT n FROM t'))
    f3 = FakeD1Database.new(rows: [], meta: { changes: 3 })
    assert_equal ref[:q3], norm(D1.create_pool(database: f3).query('DELETE FROM t'))
  end

  def verify_d1_tx(ref, pool)
    assert_equal ref[:hasTransaction], pool.respond_to?(:transaction)
    Molecule::Database.pool = pool
    tx_msg = capture_msg { Molecule::Database.with_transaction { 'never' } }
    assert_equal ref[:txError], tx_msg
  end

  def verify_d1_errors(ref)
    err_db = FakeD1Database.new(error: RuntimeError.new('datatype mismatch'))
    sql = 'INSERT INTO "comments" ("id", "body") VALUES ($1, $2)'
    err = capture_err { D1.create_pool(database: err_db).query(sql, [7, 'secret-val']) }
    assert_equal ref[:annotatedErr], { message: err.message, sql: err.sql }
    verify_d1_frozen_error(ref)
  end

  def verify_d1_frozen_error(ref)
    frozen = RuntimeError.new('driver msg')
    frozen.define_singleton_method(:code) { 'SQLITE_CONSTRAINT_UNIQUE' }
    frozen.freeze
    err = capture_err { D1.create_pool(database: FakeD1Database.new(error: frozen)).query('SELECT $1', ['x']) }
    assert_equal ref[:frozenResult], { message: err.message, code: err.code }
  end

  def verify_d1_store(ref)
    fake = FakeD1Database.new(rows: [{ 'id' => 'a', 'name' => 'row', 'count' => 2 }])
    store = D1.create_provider(database: fake)
    assert_equal ref[:foundById], norm(store.find_by_id('widgets', 'a'))
    run_d1_store_ops(store, ref)
    assert_equal ref[:storeCalls], norm(fake.calls)
    del_err = capture_msg { store.delete_many('widgets', []) }
    assert_equal ref[:emptyDelErr], del_err
  end

  def run_d1_store_ops(store, ref)
    store.find_one('widgets', [{ field: 'name', operator: 'ilike', value: '100%_\\' }])
    where = [{ field: 'id', operator: 'in', value: [] }, { field: 'name', operator: 'not_in', value: [] }]
    store.find_many('widgets', select: %w[id name], where:, orderBy: [{ field: 'name', direction: 'desc' }],
                               limit: 5, offset: 2)
    assert_equal ref[:cnt], store.count('widgets', [{ field: 'deleted_at', operator: 'is_null' }])
    store.update_by_id('widgets', 'a', { name: 'updated' })
    store.delete_by_id('widgets', 'a')
  end
end

# Parity checks for @molecule/api-database-duckdb.
module DuckdbParityChecks
  Duckdb = Molecule::Providers::DatabaseAlt::Duckdb
  Dialect = Molecule::Providers::DatabaseAlt::DuckdbDialect
  Migrator = Molecule::Providers::DatabaseAlt::DuckdbMigrator

  def verify_duckdb(ref)
    assert_equal ref[:sqlCapabilities], norm(Duckdb.sql_capabilities)
    assert_equal ref[:secrets], norm(Duckdb::SECRET_DEFINITIONS)
    verify_duckdb_ddl(ref)
    verify_duckdb_values(ref)
    verify_duckdb_config_and_lock(ref)
    verify_duckdb_store(ref)
  end

  private

  def verify_duckdb_ddl(ref)
    translated = ref[:ddlInputs].map { |sql| Dialect.translate_ddl_to_duckdb(sql) }
    assert_equal ref[:ddlTranslated], translated
    verify_duckdb_ddl_refusals(ref)
  end

  def verify_duckdb_ddl_refusals(ref)
    fk_sql = 'CREATE TABLE c (id UUID, p_id UUID REFERENCES p(id) ON DELETE CASCADE);'
    err = capture_err { Dialect.translate_ddl_to_duckdb(fk_sql, source: '0001_c.sql') }
    assert_equal ref[:fkRefusal], { message: err.message, feature: err.feature, detail: err.detail, source: err.source }
    idx_sql = 'CREATE INDEX i ON t (a) WITH (fillfactor = 70) WHERE a > 0;'
    idx_err = capture_msg { Dialect.translate_ddl_to_duckdb(idx_sql) }
    assert_equal ref[:idxOptRefusal], idx_err
  end

  def verify_duckdb_values(ref)
    vals = [nil, nil, true, false, 42, 'hi', Time.parse('2026-01-02T03:04:05.678Z'), { a: 1 }, [1, 2]]
    coerced = vals.map { |v| Dialect.coerce_duckdb_param(v) }
    assert_equal ref[:coerced], coerced
    assert_equal ref[:blobBytes], Dialect.coerce_duckdb_param([1, 2, 255].pack('C*')).bytes
    bad_err = capture_msg { Dialect.coerce_duckdb_param(:x) }
    assert_equal ref[:badParamErr], bad_err
    verify_duckdb_rows_and_idempotency(ref)
  end

  def verify_duckdb_rows_and_idempotency(ref)
    raw_rows = [{ small: 42, maxSafe: 9_007_199_254_740_991, huge: 9_007_199_254_740_993,
                  negHuge: -9_007_199_254_740_993 }]
    assert_equal ref[:normalizedRows], norm(Dialect.normalize_duckdb_rows(raw_rows))
    json_rows = [{ id: '1', meta: '{"x":true}', bad: 'not-json', other: '{"keep":1}' },
                 { id: '2', meta: nil, bad: nil, other: nil }]
    assert_equal ref[:jsonParsed], norm(Dialect.parse_json_columns(json_rows, Set['meta', 'bad']))
    verify_duckdb_idempotency(ref)
  end

  def verify_duckdb_idempotency(ref)
    checks = ['Catalog Error: Table with name "users" already exists!',
              'Catalog Error: Index with name "idx_1" already exists! — in: CREATE INDEX ...',
              'Syntax Error: syntax error at or near "already exists"']
    actual = checks.map { |m| Migrator.idempotency_error?(RuntimeError.new(m)) }
    assert_equal ref[:idempotencyChecks], actual
  end

  def verify_duckdb_config_and_lock(ref)
    with_env('DUCKDB_MEMORY_LIMIT' => nil, 'DUCKDB_THREADS' => nil, 'DUCKDB_PATH' => nil) do
      assert_equal ref[:defaultOpts], norm(Duckdb.instance_options_for)
      custom = Duckdb.instance_options_for(memoryLimit: '512MB', threads: 2, readOnly: true, config: { threads: '8' })
      assert_equal ref[:customOpts], norm(custom)
      assert_equal ref[:defaultPath], Duckdb.choose_path
      assert_equal ref[:customPath], Duckdb.choose_path(path: ':memory:')
    end
    verify_duckdb_lock(ref)
  end

  def verify_duckdb_lock(ref)
    lock = Molecule::Providers::DatabaseAlt::ConnectionLock.new(driver_name: 'DuckDB')
    rel = lock.acquire('connect()', 100)
    assert_equal ref[:lockBusy], { locked: lock.locked?, waiting: lock.waiting }
    timeout_err = capture_msg { lock.acquire('query', 10) }
    assert_equal ref[:lockTimeout], timeout_err
    rel.call
    assert_equal ref[:lockFree], { locked: lock.locked?, waiting: lock.waiting }
  end

  def verify_duckdb_store(ref)
    pool = build_fake_duckdb_pool
    store = Duckdb.create_store(pool)
    assert_equal ref[:byId], norm(store.find_by_id('docs', '1'))
    assert_equal ref[:cnt], store.count('docs', [{ field: 'title', operator: 'like', value: '%hi%' }])
    verify_duckdb_store_tail(store, pool, ref)
  end

  def verify_duckdb_store_tail(store, pool, ref)
    assert_equal ref[:updated], norm(store.update_by_id('docs', '1', {}))
    bad_op = capture_msg { store.find_one('docs', [{ field: 'id', operator: 'EQ', value: 1 }]) }
    assert_equal ref[:badOpErr], bad_op
    assert_sql_calls_equal(ref[:storeCalls], pool.calls)
  end

  def build_fake_duckdb_pool
    FakeAltSqlPool.new do |sql, _|
      if sql.include?('information_schema.columns')
        { rows: [{ 'column_name' => 'meta' }], rowCount: 1 }
      else
        { rows: [{ 'id' => '1', 'meta' => '{"k":"v"}', 'count' => 3 }], rowCount: 1 }
      end
    end
  end
end

# Parity checks for @molecule/api-database-motherduck.
module MotherduckParityChecks
  Motherduck = Molecule::Providers::DatabaseAlt::Motherduck

  def verify_motherduck(ref)
    assert_equal ref[:sqlCapabilities], norm(Motherduck.sql_capabilities)
    assert_equal ref[:defaultTokenEnv], Motherduck::DEFAULT_TOKEN_ENV
    assert_equal ref[:secrets], norm(Motherduck::SECRET_DEFINITIONS)
    verify_motherduck_defaults(ref)
    verify_motherduck_overrides(ref)
  end

  private

  def verify_motherduck_defaults(ref)
    with_env('MOTHERDUCK_TOKEN' => nil, 'motherduck_token' => nil, 'MOTHERDUCK_DATABASE' => nil) do
      assert_equal ref[:defaultConn], Motherduck.choose_connection_string
      assert_equal ref[:configConn], Motherduck.choose_connection_string(connectionString: 'md:analytics')
      verify_motherduck_tokens(ref)
    end
  end

  def verify_motherduck_tokens(ref)
    assert_nil Motherduck.resolve_token
    assert_equal ref[:tokDirect], Motherduck.resolve_token(token: 'tok_123')
    err = capture_err { Motherduck.create_pool.query('SELECT 1') }
    assert_equal ref[:missingTokenErr], { message: err.message, statusCode: err.status_code, errorKey: err.error_key }
  end

  def verify_motherduck_overrides(ref)
    with_env('MOTHERDUCK_DATABASE' => 'md:from_env', 'CUSTOM_MD_TOK' => 'tok_custom') do
      assert_equal ref[:envConn], Motherduck.choose_connection_string
      assert_equal ref[:tokEnv], Motherduck.resolve_token(tokenEnv: 'CUSTOM_MD_TOK')
    end
  end
end

# Parity checks for @molecule/api-database-pglite.
module PgliteParityChecks
  Pglite = Molecule::Providers::DatabaseAlt::Pglite
  PgMigrator = Molecule::Providers::DatabaseAlt::PgliteMigrator

  def verify_pglite(ref)
    assert_equal ref[:sqlCapabilities], norm(Pglite.sql_capabilities)
    assert_equal ref[:secrets], norm(Pglite::SECRET_DEFINITIONS)
    verify_pglite_dirs_and_idempotency(ref)
    verify_pglite_lock_and_store(ref)
  end

  private

  def verify_pglite_dirs_and_idempotency(ref)
    with_env('PGLITE_DATA_DIR' => nil) do
      assert_equal ref[:defaultDir], Pglite.choose_data_dir
      assert_equal ref[:memDir], Pglite.choose_data_dir(dataDir: 'memory://')
    end
    with_env('PGLITE_DATA_DIR' => '/tmp/pg') { assert_equal ref[:envDir], Pglite.choose_data_dir }
    checks = build_pg_idempotency_samples.map { |e| PgMigrator.idempotency_error?(e) }
    assert_equal ref[:idempotency], checks
  end

  def build_pg_idempotency_samples
    [coded_err('dup', '42P07'), coded_err('multiple primary keys for table "t" are not allowed', '42P16'),
     coded_err('invalid table definition', '42P16'), coded_err('syntax', '42601'),
     RuntimeError.new('relation "x" already exists'), RuntimeError.new('permission denied')]
  end

  def verify_pglite_lock_and_store(ref)
    lock = Molecule::Providers::DatabaseAlt::ConnectionLock.new(driver_name: 'PGlite')
    rel = lock.acquire('transaction()', 100)
    timeout_err = capture_msg { lock.acquire('query', 10) }
    assert_equal ref[:lockTimeout], timeout_err
    rel.call
    verify_pglite_store_calls(ref)
  end

  def verify_pglite_store_calls(ref)
    pool = build_fake_pglite_pool
    store = Pglite.create_store(pool)
    assert_nil store.find_by_id('invoices', 'not-a-uuid')
    assert_equal ref[:invalidUuidDel], norm(store.delete_by_id('invoices', 'not-a-uuid'))
    run_pglite_store_ops(store, ref)
    assert_sql_calls_equal(ref[:storeCalls], pool.calls)
  end

  def build_fake_pglite_pool
    FakeAltSqlPool.new do |sql, values|
      next { rows: [{ '?column?' => 1 }], rowCount: 1 } if sql.include?("column_name = 'id'")
      next { rows: [{ 'column_name' => 'items' }], rowCount: 1 } if sql.include?("data_type IN ('json', 'jsonb')")
      raise coded_err('invalid input syntax for type uuid: "not-a-uuid"', '22P02') if values&.first == 'not-a-uuid'

      { rows: [{ 'id' => '11111111-1111-1111-1111-111111111111', 'count' => '5' }], rowCount: 1 }
    end
  end

  def run_pglite_store_ops(store, ref)
    store.create('invoices', { id: '11111111-1111-1111-1111-111111111111', items: [{ qty: 2 }] })
    where = [{ field: 'status', operator: 'in', value: %w[open paid] },
             { field: 'tag', operator: 'not_in', value: ['spam'] },
             { field: 'note', operator: 'ilike', value: '50%_off' }]
    store.find_many('invoices', where:, limit: 10)
    assert_equal ref[:pgCount], store.count('invoices')
    store.update_many('invoices', [{ field: 'status', operator: '=', value: 'open' }], { items: [{ qty: 3 }] })
  end
end

# Target and SQLite root validation helpers for @molecule/api-database-remote.
module RemoteTargetChecks
  Remote = Molecule::Providers::DatabaseAlt::Remote
  REMOTE_TARGET_CASES = [
    ['postgresql://u:p@db.public.test:5432/app?sslmode=require', 'postgresql', {}],
    ['postgresql://u:p@db.public.test:5432/app?sslmode=verify-full', 'postgresql', {}],
    ['postgresql://u:p@v6.public.test:5432/app', 'postgresql', {}],
    ['mysql://u:p@db.public.test:3306/app?ssl=true', 'mysql', {}],
    ['postgresql://u:p@local.test:5432/app', 'postgresql', {}],
    ['postgresql://u:p@local.test:5432/app', 'postgresql', { allow_private_networks: true }],
    ['postgresql://u:p@mixed.test:5432/app', 'postgresql', {}],
    ['postgresql://u:p@missing.test:5432/app', 'postgresql', {}],
    ['socket:///var/run/postgresql/app', 'postgresql', {}],
    ['postgresql://u:p@a.com,b.com/app', 'postgresql', {}],
    ['postgresql://u:p@db.public.test/app?sslkey=/etc/passwd', 'postgresql', {}],
    ['postgresql://u:p@db.public.test/app?sslmode=require&sslmode=disable', 'postgresql', {}],
    ['not a url', 'postgresql', {}]
  ].freeze

  private

  def verify_remote_targets(ref)
    resolver = build_public_resolver
    actual = REMOTE_TARGET_CASES.map { |url, engine, opts| run_target_case(url, engine, opts, resolver) }
    assert_equal ref[:targetResults], actual
  end

  def build_public_resolver
    lambda do |host|
      case host
      when 'db.public.test' then [{ address: '93.184.216.34', family: 4 }]
      when 'v6.public.test' then [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]
      when 'local.test' then [{ address: '127.0.0.1', family: 4 }]
      when 'mixed.test' then [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]
      else raise 'ENOTFOUND'
      end
    end
  end

  def run_target_case(url, engine, opts, resolver)
    res = Remote.server_target(url, engine, **opts, resolve: resolver)
    { ok: true, connectionString: res[:connectionString], hasSsl: !res[:ssl].nil?,
      rejectUnauthorized: res.dig(:ssl, :rejectUnauthorized) }
  rescue Remote::RemoteDbError => e
    { ok: false, code: e.code, message: e.message }
  end

  def verify_remote_sqlite_roots(ref)
    Dir.mktmpdir('mol-remote-rb-') do |root|
      sub = File.join(root, 'sub')
      FileUtils.mkdir_p(sub)
      db_file = File.join(sub, 'app.db')
      File.write(db_file, '')
      check_sqlite_root_cases(ref[:sqliteChecks], root, db_file)
    end
  end

  def check_sqlite_root_cases(expected, root, db_file)
    assert_equal expected[0], { ok: true, path: Remote.sqlite_file_within(':memory:', []) }
    no_roots = capture_remote_err { Remote.sqlite_file_within(db_file, []) }
    assert_equal expected[1], no_roots
    assert_equal File.realpath(db_file), Remote.sqlite_file_within(db_file, [root])
    escaped = capture_remote_err { Remote.sqlite_file_within(File.join(root, '..', 'escape.db'), [root]) }
    assert_equal expected[3], escaped
  end
end

# Parity checks for @molecule/api-database-remote.
module RemoteParityChecks
  include RemoteTargetChecks

  Remote = Molecule::Providers::DatabaseAlt::Remote

  def verify_remote(ref)
    mutating = ref[:sqlSamples].map { |sql| Remote.mutating?(sql) }
    assert_equal ref[:mutating], mutating
    verify_remote_targets(ref)
    verify_remote_sqlite_roots(ref)
    verify_remote_client(ref)
    verify_native_sqlite_roundtrip
  end

  private

  def verify_remote_client(ref)
    assert_equal ref[:parseMysqlDb], [Remote.parse_mysql_database('mysql://u:p@host:3306/my%20db'),
                                      Remote.parse_mysql_database('mysql://u:p@host:3306/')]
    assert_equal ref[:quoteIdentifier], Remote.quote_identifier('a"b')
    db = Remote.connect_remote({ url: ':memory:', type: 'sqlite', readonly: true },
                               hooks: { sqlite_factory: ->(_f, _o) { FakeRemoteSqliteDb.new } })
    verify_remote_db_ops(db, ref)
  end

  def verify_remote_db_ops(db, ref)
    assert_equal [ref[:schemas], ref[:tables], ref[:described]],
                 [norm(db.list_schemas), norm(db.list_tables), norm(db.describe_table('main', 'users'))]
    missing = capture_remote_err(include_ok: false) { db.describe_table('main', 'nope') }
    assert_equal ref[:missingTable], missing
    verify_remote_cap_and_disconnect(db, ref)
  end

  def verify_remote_cap_and_disconnect(db, ref)
    capped = norm(db.run_query('SELECT id FROM users', [], { maxRows: 2 }))
    capped.delete(:executionTimeMs)
    assert_equal ref[:capped], capped
    ro_err = capture_remote_err(include_ok: false) { db.run_query('DELETE FROM users') }
    assert_equal ref[:readonlyErr], ro_err
    db.disconnect
    after_err = capture_remote_err(include_ok: false) { db.list_schemas }
    assert_equal ref[:afterDisconnect], after_err
  end

  def verify_native_sqlite_roundtrip
    db = Remote.connect_remote({ url: ':memory:', type: 'sqlite', readonly: false })
    db.run_query('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)')
    db.run_query('INSERT INTO items (id, name) VALUES (?, ?)', [1, 'alpha'])
    res = db.run_query('SELECT id, name FROM items')
    assert_equal [{ 'id' => 1, 'name' => 'alpha' }], res[:rows]
    assert_equal 'items', db.describe_table('main', 'items')[:name]
    db.disconnect
  end

  def capture_remote_err(include_ok: true)
    yield
  rescue Remote::RemoteDbError => e
    include_ok ? { ok: false, code: e.code, message: e.message } : { code: e.code, message: e.message }
  end
end

# Published-npm parity tests for the five alternative database packages.
class DatabaseAltTest < Minitest::Test
  include D1ParityChecks
  include DuckdbParityChecks
  include MotherduckParityChecks
  include PgliteParityChecks
  include RemoteParityChecks

  raw, err, status = Open3.capture3('node', File.join(__dir__, 'reference/database_alt.mjs'))
  raise "Published database_alt reference failed: #{err}" unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    silent = Object.new
    Molecule::Logger::LEVELS.take(5).each { |lvl| silent.define_singleton_method(lvl) { |*| nil } }
    Molecule::Logger.logger = silent
  end

  def teardown
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_database_d1 = verify_d1(REF.fetch(:d1))
  def test_database_duckdb = verify_duckdb(REF.fetch(:duckdb))
  def test_database_motherduck = verify_motherduck(REF.fetch(:motherduck))
  def test_database_pglite = verify_pglite(REF.fetch(:pglite))
  def test_database_remote = verify_remote(REF.fetch(:remote))

  private

  def norm(val) = JSON.parse(JSON.generate(val), symbolize_names: true)
  def normalize_sql_call(call) = { sql: call[:sql].gsub(/\s+/, ' ').strip, values: call[:values] }

  def assert_sql_calls_equal(expected, actual)
    exp = expected.map { |c| normalize_sql_call(c) }
    act = actual.map { |c| normalize_sql_call(norm(c)) }
    assert_equal exp, act
  end

  def coded_err(msg, code)
    e = RuntimeError.new(msg)
    e.define_singleton_method(:code) { code }
    e
  end

  def capture_err
    yield
    nil
  rescue StandardError => e
    e
  end

  def capture_msg(&) = capture_err(&)&.message

  def with_env(pairs)
    saved = pairs.keys.to_h { |k| [k, ENV.fetch(k, nil)] }
    pairs.each { |k, v| v.nil? ? ENV.delete(k) : ENV[k] = v }
    yield
  ensure
    saved.each { |k, v| v.nil? ? ENV.delete(k) : ENV[k] = v }
  end
end
