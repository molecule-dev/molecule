# frozen_string_literal: true

require 'base64'
require 'fileutils'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'stringio'
require 'tmpdir'
require 'zlib'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/logger'
require_relative '../lib/molecule/providers/project_archive/object_storage'
require_relative '../lib/molecule/providers/project_archive/external_state/d1'
require_relative '../lib/molecule/providers/project_archive/external_state/duckdb'
require_relative '../lib/molecule/providers/project_archive/external_state/motherduck'
require_relative '../lib/molecule/providers/project_archive/external_state/mysql'
require_relative '../lib/molecule/providers/project_archive/external_state/pglite'
require_relative '../lib/molecule/providers/project_archive/external_state/postgresql'
require_relative '../lib/molecule/providers/project_archive/external_state/sqlite'

Molecule::Bond.unexpect_bond('project-archive')

# In-memory upload provider double for object-storage archive tests.
class MemoryArchiveUploads
  attr_reader :blobs

  def initialize(corrupt_readback: false)
    @blobs = {}
    @seq = 0
    @corrupt_readback = corrupt_readback
  end

  def upload(_field, stream, _info)
    @seq += 1
    id = "stored-#{@seq}"
    @blobs[id] = @corrupt_readback ? 'corrupt-bytes'.b : stream.read.b
    { id: }
  end

  def get_file(id)
    bytes = @blobs[id]
    bytes ? StringIO.new(bytes) : nil
  end

  def delete_file(id) = @blobs.delete(id)
end

# Upload provider double without get_file support.
class WriteOnlyArchiveUploads
  def initialize = @seq = 0

  def upload(_field, stream, _info)
    @seq += 1
    stream.read
    { id: "stored-#{@seq}" }
  end

  def delete_file(_id) = nil
end

# Fake external dump/restore runner recording CLI invocations and payloads.
class FakeDumpRunner
  attr_reader :logged

  def initialize(dump_payload:, cmd_dump:, cmd_restore:, env_keys:)
    @dump_payload = dump_payload
    @cmd_dump = cmd_dump
    @cmd_restore = cmd_restore
    @env_keys = env_keys
    @logged = []
  end

  def dump_to_file(command, args, dest_path, env = {})
    entry = { cmd: command, args: }
    @env_keys.each { |out_key, env_key| entry[out_key] = env[env_key] }
    @logged << entry
    File.binwrite(dest_path, @dump_payload)
    @dump_payload.bytesize
  end

  def restore_from_file(command, args, src_path, env = {})
    entry = { cmd: command, args:, stdin: File.binread(src_path) }
    @env_keys.each { |out_key, env_key| entry[out_key] = env[env_key] }
    @logged << entry
    nil
  end
end

# Parity checks for @molecule/api-project-archive-object-storage.
module ObjectStorageArchiveChecks
  ObjStorage = Molecule::Providers::ProjectArchive::ObjectStorage

  def verify_object_storage(ref)
    verify_roundtrip(ref)
    verify_corrupt_and_unverified(ref)
    verify_guard_errors(ref)
  end

  private

  def verify_roundtrip(ref)
    uploads = MemoryArchiveUploads.new
    provider = ObjStorage.create_project_archive_provider(uploads:)
    res = provider.archive(sample_archive_input)
    assert_equal ref[:archived].slice(:verified, :verification, :orphanCleanup),
                 norm(res.slice(:verified, :verification, :orphanCleanup))
    verify_js_status(uploads, provider, ref)
    verify_js_restore_and_remove(provider, ref)
  end

  def sample_archive_input
    { projectId: 'proj-alpha', metadata: { env: 'prod', region: 'us' },
      parts: [{ path: 'source/index.ts', content: "export const x = 1\n".b, mode: 0o4755,
                kind: 'source', meta: { lang: 'ts', role: 'entry' } },
              { path: 'database/main.dump', content: [0, 1, 2, 255, 10].pack('C*'),
                kind: 'database', meta: { engine: 'postgresql' } }],
      requiredPaths: ['source/index.ts'] }
  end

  def verify_js_status(uploads, provider, ref)
    uploads.blobs['js-artifact'] = Base64.strict_decode64(ref[:artifactBase64])
    st = provider.status('js-artifact')
    assert_equal ref[:status].slice(:projectId, :archivedAt), st.slice(:projectId, :archivedAt)
    assert_equal ref[:archived][:manifest], norm(st[:manifest])
  end

  def verify_js_restore_and_remove(provider, ref)
    restored = provider.restore(projectId: 'proj-dest', storageId: 'js-artifact')
    assert_equal ref[:restored], format_restored(restored)
    provider.remove('js-artifact')
    assert_nil provider.status('js-artifact')
  end

  def format_restored(restored)
    parts = restored[:parts].map do |p|
      { path: p[:path], mode: p[:mode], kind: p[:kind], meta: norm(p[:meta]), bytes: p[:content].bytes }
    end
    { projectId: restored[:projectId], parts: }
  end

  def verify_corrupt_and_unverified(ref)
    verify_corrupt_readback(ref)
    verify_unverified_modes(ref)
  end

  def verify_corrupt_readback(ref)
    uploads = MemoryArchiveUploads.new(corrupt_readback: true)
    res = ObjStorage.create_project_archive_provider(uploads:).archive(tiny_input('proj-corrupt'))
    actual = { verified: res[:verified], verification: res[:verification].slice(:downloaded, :checksumMatched),
               orphanCleanup: norm(res[:orphanCleanup]), blobsRemaining: uploads.blobs.size }
    assert_equal ref[:corruptRes], actual
  end

  def verify_unverified_modes(ref)
    no_verify = ObjStorage.create_project_archive_provider(uploads: MemoryArchiveUploads.new, verifyOnArchive: false)
                          .archive(tiny_input('proj-noverify'))
    assert_equal ref[:noVerifyRes], summarize_unverified(no_verify)
    no_get = ObjStorage.create_project_archive_provider(uploads: WriteOnlyArchiveUploads.new)
                       .archive(tiny_input('proj-noget'))
    assert_equal ref[:noGetRes], summarize_unverified(no_get)
  end

  def summarize_unverified(res)
    { verified: res[:verified], error: res[:verification][:error], orphanCleanup: norm(res[:orphanCleanup]) }
  end

  def tiny_input(id) = { projectId: id, parts: [{ path: 'a.txt', content: 'hi'.b }] }

  def verify_guard_errors(ref)
    prov = ObjStorage.create_project_archive_provider(uploads: MemoryArchiveUploads.new)
    assert_equal ref[:guardErrors], archive_guard_errors(prov).merge(path_guard_errors(prov))
  end

  def archive_guard_errors(prov)
    missing_req = capture_msg do
      prov.archive(projectId: 'p', parts: [one_part('a.txt')], requiredPaths: ['missing.txt'])
    end
    { empty: capture_msg { prov.archive(projectId: 'p', parts: []) },
      minPartsZero: capture_msg { prov.archive(projectId: 'p', parts: [], minParts: 0) },
      missingRequired: missing_req,
      emptyRemove: capture_msg { prov.remove('') },
      missingStorageId: capture_msg { prov.restore(projectId: 'p', storageId: '') } }
  end

  def path_guard_errors(prov)
    { traversal: capture_msg { prov.archive(projectId: 'p', parts: [one_part('a/../b')]) },
      backslash: capture_msg { prov.archive(projectId: 'p', parts: [one_part('config\\.env')]) },
      padded: capture_msg { prov.archive(projectId: 'p', parts: [one_part('.env ')]) },
      collision: capture_msg { prov.archive(projectId: 'p', parts: [one_part('Readme.md'), one_part('readme.md')]) } }
  end

  def one_part(path) = { path:, content: 'x'.b }
end

# Parity checks for D1 external-state provider.
module ExternalStateD1Checks
  Ext = Molecule::Providers::ProjectArchive::ExternalState

  def verify_ext_d1(ref)
    assert_equal ref[:kind], Ext::D1::KIND
    Dir.mktmpdir('mol-ext-d1-rb-') { |root| run_ext_d1_suite(root, ref) }
  end

  private

  def run_ext_d1_suite(root, ref)
    work, log_file, wrangler = create_fake_wrangler(root)
    prov = Ext::D1.create_provider(database_names: method(:d1_db_lookup), wrangler_path: wrangler,
                                   wrangler_args: ['--config', 'wrangler.toml'], remote: false)
    assert_equal ref[:emptyCap], norm(prov.capture(projectId: 'none', workDir: work))
    cap = prov.capture(projectId: 'p1', workDir: work)
    assert_equal ref[:cap], format_text_capture(cap)
    verify_ext_d1_restore(root, prov, cap, log_file, ref)
    verify_ext_d1_errors(work, prov, wrangler, ref)
  end

  def d1_db_lookup(id)
    return [] if id == 'none'

    id == 'empty' ? ['empty_db'] : ['mol_app']
  end

  def create_fake_wrangler(root)
    work = File.join(root, 'work')
    FileUtils.mkdir_p(work)
    log_file = File.join(root, 'wrangler.log')
    wrangler = File.join(root, 'fake-wrangler')
    File.write(wrangler, fake_wrangler_script(log_file))
    File.chmod(0o755, wrangler)
    [work, log_file, wrangler]
  end

  def fake_wrangler_script(log_file)
    <<~RUBY
      #!/usr/bin/env ruby
      require 'json'
      File.open(#{log_file.inspect}, 'a') { |f| f.puts(JSON.generate(ARGV)) }
      idx = ARGV.index('--output')
      if idx
        db = ARGV[2]
        File.write(ARGV[idx + 1], db == 'empty_db' ? '' : "-- dump of \#{db}\\nSELECT 1;\\n")
      end
    RUBY
  end

  def verify_ext_d1_restore(root, prov, cap, log_file, ref)
    extracted = write_temp_part(root, 'extracted.sql', cap[:parts].first[:content])
    prov.restore(projectId: 'p1', records: cap[:records], partPath: ->(_) { extracted })
    logged = File.readlines(log_file).map { |l| JSON.parse(l)[0, 6] }
    assert_equal [ref[:exportArgs], ref[:executeArgs]], logged
  end

  def verify_ext_d1_errors(work, prov, wrangler, ref)
    zero_err = capture_msg { prov.capture(projectId: 'empty', workDir: work) }
    bad_err = capture_msg do
      Ext::D1.create_provider(database_names: ->(_) { ['-bad'] }, wrangler_path: wrangler)
             .capture(projectId: 'p1', workDir: work)
    end
    dup_err = capture_msg do
      Ext::D1.create_provider(database_names: ->(_) { %w[a a] }, wrangler_path: wrangler)
             .capture(projectId: 'p1', workDir: work)
    end
    assert_equal [ref[:zeroErr], ref[:badNamesErr], ref[:dupNamesErr]], [zero_err, bad_err, dup_err]
  end
end

# Parity checks for DuckDB and MotherDuck external-state providers.
module ExternalStateFileAndCloudChecks
  Ext = Molecule::Providers::ProjectArchive::ExternalState

  def verify_ext_duckdb(ref)
    assert_equal ref[:kind], Ext::Duckdb::KIND
    Dir.mktmpdir('mol-ext-duck-rb-') { |root| run_ext_duckdb_suite(root, ref) }
  end

  def verify_ext_motherduck(ref)
    assert_equal ref[:kind], Ext::Motherduck::KIND
    with_env('MOTHERDUCK_TOKEN' => nil) do
      err = capture_msg do
        Ext::Motherduck.create_provider(databases: ->(_) { ['my_db'] }).capture(projectId: 'p1', workDir: Dir.tmpdir)
      end
      assert_equal ref[:missingTokenErr], err
    end
    verify_ext_motherduck_validation(ref)
  end

  private

  def run_ext_duckdb_suite(root, ref)
    db_path = File.join(root, 'app.duckdb')
    File.binwrite(db_path, 'DUCKDB-MAIN')
    File.binwrite("#{db_path}.wal", 'DUCKDB-WAL')
    paths_fn = ->(id) { id == 'missing' ? [File.join(root, 'nope.duckdb')] : [db_path] }
    prov = Ext::Duckdb.create_provider(database_paths: paths_fn)
    cap = prov.capture(projectId: 'p1', workDir: root)
    verify_ext_duckdb_cap(cap, ref)
    verify_ext_duckdb_restore(root, db_path, prov, cap, ref)
  end

  def verify_ext_duckdb_cap(cap, ref)
    kinds = cap[:records].map { |r| r[:kind] }
    suffixes = cap[:parts].map { |p| p[:path].end_with?('.wal') }
    assert_equal [ref[:partCount], ref[:recordKinds], ref[:partSuffixes]], [cap[:parts].length, kinds, suffixes]
  end

  def verify_ext_duckdb_restore(root, db_path, prov, cap, ref)
    part_map = stage_parts(root, cap[:parts])
    File.delete(db_path, "#{db_path}.wal")
    prov.restore(projectId: 'p1', records: cap[:records], partPath: ->(p) { part_map.fetch(p) })
    assert_equal [ref[:restoredMain], ref[:restoredWal]], [File.binread(db_path), File.binread("#{db_path}.wal")]
    assert_missing_db_refused(prov, root, ref)
  end

  def assert_missing_db_refused(prov, root, ref)
    err = capture_msg { prov.capture(projectId: 'missing', workDir: root) }
    assert_equal ref[:missingErrHasRefusal], err.include?('Refusing to treat a missing configured database')
  end

  def stage_parts(root, parts)
    dir = File.join(root, 'parts')
    FileUtils.mkdir_p(dir)
    parts.each_with_index.to_h do |part, idx|
      file = File.join(dir, idx.to_s)
      File.binwrite(file, part[:content])
      [part[:path], file]
    end
  end

  def verify_ext_motherduck_validation(ref)
    empty = Ext::Motherduck.create_provider(databases: ->(_) { [] }, token: 'tok')
                           .capture(projectId: 'p1', workDir: Dir.tmpdir)
    assert_equal ref[:emptyCap], norm(empty)
    verify_ext_motherduck_errors(ref)
  end

  def verify_ext_motherduck_errors(ref)
    bad = capture_msg { md_prov(['bad/name']).capture(projectId: 'p1', workDir: Dir.tmpdir) }
    dup = capture_msg { md_prov(%w[md:db1 db1]).capture(projectId: 'p1', workDir: Dir.tmpdir) }
    rec = { kind: 'motherduck', id: 'other:schema.sql', part: 'p', detail: { database: 'other' } }
    unconf = capture_msg do
      md_prov(['db1']).restore(projectId: 'p1', records: [rec], partPath: ->(_) { '/nonexistent' })
    end
    assert_equal [ref[:badNameErr], ref[:dupNameErr], ref[:unconfiguredRestoreErr]], [bad, dup, unconf]
  end

  def md_prov(names) = Ext::Motherduck.create_provider(databases: ->(_) { names }, token: 'tok')
end

# Parity checks for MySQL and PostgreSQL external-state providers.
module ExternalStateNetworkSqlChecks
  Ext = Molecule::Providers::ProjectArchive::ExternalState

  def verify_ext_mysql(ref)
    assert_equal ref[:kind], Ext::Mysql::KIND
    assert_equal ref[:parsed], norm(Ext::Mysql.parse_connection('mysql://alice:s%40cret@db.host:3307/app_db'))
    no_db = capture_msg { Ext::Mysql.parse_connection('mysql://alice@db.host:3306/') }
    bad_url = capture_msg { Ext::Mysql.parse_connection('not a url') }
    assert_equal [ref[:noDbErr], ref[:badUrlErr]], [no_db, bad_url]
    run_ext_mysql_capture(ref)
  end

  def verify_ext_pg(ref)
    assert_equal ref[:kind], Ext::Postgresql::KIND
    assert_equal ref[:parsed], norm(Ext::Postgresql.parse_connection('postgresql://bob:s%40cret@pg.host:5433/prod_db'))
    no_db = capture_msg { Ext::Postgresql.parse_connection('postgresql://bob@pg.host:5432/') }
    bad_url = capture_msg { Ext::Postgresql.parse_connection('not a url') }
    assert_equal [ref[:noDbErr], ref[:badUrlErr]], [no_db, bad_url]
    run_ext_pg_capture(ref)
  end

  private

  def run_ext_mysql_capture(ref)
    Dir.mktmpdir('mol-ext-mysql-rb-') do |root|
      runner = FakeDumpRunner.new(dump_payload: "-- mysql dump\nSELECT 1;\n", cmd_dump: 'mysqldump',
                                  cmd_restore: 'mysql', env_keys: { pwd: 'MYSQL_PWD' })
      url = 'mysql://alice:pw@127.0.0.1:3307/shop_db'
      prov = Ext::Mysql.create_provider(database_urls: ->(_) { [url] }, runner:)
      verify_cli_roundtrip(root, 'in.sql', prov, runner, ref)
    end
  end

  def run_ext_pg_capture(ref)
    Dir.mktmpdir('mol-ext-pg-rb-') do |root|
      runner = FakeDumpRunner.new(dump_payload: 'PGDMP-DATA', cmd_dump: 'pg_dump', cmd_restore: 'pg_restore',
                                  env_keys: { pgdb: 'PGDATABASE', pgpw: 'PGPASSWORD' })
      url = 'postgresql://bob:pw@127.0.0.1:5433/prod_db'
      prov = Ext::Postgresql.create_provider(database_urls: ->(_) { [url] }, runner:)
      verify_cli_roundtrip(root, 'in.dump', prov, runner, ref)
    end
  end

  def verify_cli_roundtrip(root, filename, prov, runner, ref)
    cap = prov.capture(projectId: 'p1', workDir: root)
    dump_file = write_temp_part(root, filename, cap[:parts].first[:content])
    prov.restore(projectId: 'p1', records: cap[:records], partPath: ->(_) { dump_file })
    assert_equal ref[:cap], format_text_capture(cap)
    assert_equal ref[:logged], norm(runner.logged)
  end
end

# Parity checks for PGlite and SQLite external-state providers.
module ExternalStateEmbeddedSqlChecks
  Ext = Molecule::Providers::ProjectArchive::ExternalState

  def verify_ext_pglite(ref)
    assert_equal ref[:kind], Ext::Pglite::KIND
    assert_equal ref[:dumpFormat], Ext::Pglite::DUMP_FORMAT
    assert_equal ref[:sha256], Ext::Pglite.sha256_hex('abc'.b)
    assert_equal ref[:canonicalCounts], Ext::Pglite.canonical_counts(b: '2', a: '1')
    Dir.mktmpdir('mol-ext-pglite-rb-') { |root| run_ext_pglite_suite(root, ref) }
  end

  def verify_ext_sqlite(ref)
    assert_equal ref[:kind], Ext::Sqlite::KIND
    Dir.mktmpdir('mol-ext-sqlite-rb-') { |root| run_ext_sqlite_suite(root, ref) }
  end

  private

  def run_ext_pglite_suite(root, ref)
    mem_prov = Ext::Pglite.create_provider(data_dirs: ->(_) { ['memory://'] })
    mem_cap = mem_prov.capture(projectId: 'p1', workDir: root)
    assert_equal ref[:memCap], norm(mem_cap)
    mem_prov.restore(projectId: 'p1', records: mem_cap[:records], partPath: ->(_) { '' })
    verify_ext_pglite_errors(root, ref)
    verify_ext_pglite_gzip(ref)
  end

  def verify_ext_pglite_errors(root, ref)
    scheme = capture_msg { pglite_prov(['idb://browser-db']).capture(projectId: 'p1', workDir: root) }
    dup = capture_msg { pglite_prov(%w[memory:// memory://]).capture(projectId: 'p1', workDir: root) }
    assert_equal [ref[:schemeErr], ref[:dupErr]], [scheme, dup]
    verify_ext_pglite_bad_format(root, ref)
  end

  def verify_ext_pglite_bad_format(root, ref)
    db_dir = File.join(root, 'db')
    rec = { kind: 'pglite', id: db_dir, part: 'p',
            detail: { format: 'wrong', sha256: '0' * 64, bytes: 1, tables: '{}' } }
    err = capture_msg { pglite_prov([db_dir]).restore(projectId: 'p1', records: [rec], partPath: ->(_) { '' }) }
    assert_equal ref[:badFormatHasMsg], err.include?('in format wrong; this provider reads pglite-datadir-tar-gzip')
  end

  def pglite_prov(dirs) = Ext::Pglite.create_provider(data_dirs: ->(_) { dirs })

  def verify_ext_pglite_gzip(ref)
    gz = Molecule::Providers::ProjectArchive::Tar.gzip_bytes('hello pglite'.b)
    assert_equal ref[:inflated], Ext::Pglite.inflate_dump(gz, 100)
    inflate_err = capture_msg { Ext::Pglite.inflate_dump(gz, 5) }
    assert_equal ref[:inflateErr], inflate_err
    assert_equal ref[:joinedErr], Ext::Pglite::JoinedInstanceError.new('/data/pg').message
  end

  def run_ext_sqlite_suite(root, ref)
    db_path = File.join(root, 'data.sqlite')
    File.write(db_path, 'SQLITE-FILE')
    runner = FakeDumpRunner.new(dump_payload: "BEGIN TRANSACTION;\nCOMMIT;\n",
                                cmd_dump: 'sqlite3', cmd_restore: 'sqlite3', env_keys: {})
    paths_fn = ->(id) { id == 'missing' ? [File.join(root, 'missing.sqlite')] : [db_path] }
    prov = Ext::Sqlite.create_provider(database_paths: paths_fn, runner:)
    cap = prov.capture(projectId: 'p1', workDir: root)
    verify_ext_sqlite_restore(root, prov, cap, runner, ref)
  end

  def verify_ext_sqlite_restore(root, prov, cap, runner, ref)
    dump_file = write_temp_part(root, 'in.sql', cap[:parts].first[:content])
    prov.restore(projectId: 'p1', records: cap[:records], partPath: ->(_) { dump_file })
    assert_equal ref[:cap], format_sqlite_capture(cap)
    verify_ext_sqlite_logs_and_missing(root, prov, runner, ref)
  end

  def verify_ext_sqlite_logs_and_missing(root, prov, runner, ref)
    assert_equal [ref[:dumpArgsTail], ref[:restoreStdin]], [runner.logged[0][:args][2], runner.logged[1][:stdin]]
    err = capture_msg { prov.capture(projectId: 'missing', workDir: root) }
    assert_equal ref[:missingErrHasRefusal], err.include?('Refusing to treat a missing configured database')
  end

  def format_sqlite_capture(cap)
    parts = cap[:parts].map do |p|
      { path: p[:path].end_with?('.sql'), kind: p[:kind], engine: p[:meta]['engine'], text: p[:content] }
    end
    { parts:, recordKind: cap[:records].first[:kind] }
  end
end

# Published-npm parity tests for all eight project-archive packages.
class ProjectArchiveProvidersTest < Minitest::Test
  include ObjectStorageArchiveChecks
  include ExternalStateD1Checks
  include ExternalStateFileAndCloudChecks
  include ExternalStateNetworkSqlChecks
  include ExternalStateEmbeddedSqlChecks

  raw, err, status = Open3.capture3('node', File.join(__dir__, 'reference/project_archive_providers.mjs'))
  raise "Published project_archive_providers reference failed: #{err}" unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    silent = Object.new
    Molecule::Logger::LEVELS.take(5).each { |lvl| silent.define_singleton_method(lvl) { |*| nil } }
    Molecule::Logger.logger = silent
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_project_archive_object_storage = verify_object_storage(REF.fetch(:objectStorage))
  def test_project_archive_external_state_d1 = verify_ext_d1(REF.fetch(:extD1))
  def test_project_archive_external_state_duckdb = verify_ext_duckdb(REF.fetch(:extDuckdb))
  def test_project_archive_external_state_motherduck = verify_ext_motherduck(REF.fetch(:extMotherduck))
  def test_project_archive_external_state_mysql = verify_ext_mysql(REF.fetch(:extMysql))
  def test_project_archive_external_state_pglite = verify_ext_pglite(REF.fetch(:extPglite))
  def test_project_archive_external_state_postgresql = verify_ext_pg(REF.fetch(:extPg))
  def test_project_archive_external_state_sqlite = verify_ext_sqlite(REF.fetch(:extSqlite))

  private

  def norm(val) = JSON.parse(JSON.generate(val), symbolize_names: true)

  def write_temp_part(root, filename, content)
    path = File.join(root, filename)
    File.binwrite(path, content)
    path
  end

  def format_text_capture(cap)
    parts = cap[:parts].map { |p| { path: p[:path], kind: p[:kind], meta: norm(p[:meta]), text: p[:content] } }
    { parts:, records: norm(cap[:records]) }
  end

  def capture_msg
    yield
    nil
  rescue StandardError => e
    e.message
  end

  def with_env(pairs)
    saved = pairs.keys.to_h { |k| [k, ENV.fetch(k, nil)] }
    pairs.each { |k, v| v.nil? ? ENV.delete(k) : ENV[k] = v }
    yield
  ensure
    saved.each { |k, v| v.nil? ? ENV.delete(k) : ENV[k] = v }
  end
end
