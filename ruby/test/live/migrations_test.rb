# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'open3'
require 'securerandom'
require 'uri'

class MigrationsTest < Minitest::Test
  ENV_KEYS = { postgresql: 'DATABASE_URL', mysql: 'MYSQL_URL', sqlite: 'SQLITE_PATH' }.freeze

  def setup
    require_relative '../../lib/molecule/providers/sql/migrator'
    @database = Molecule::Database
    @sql = Molecule::Providers::Sql
  end

  def teardown
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_postgresql = exercise(:postgresql)
  def test_mysql = exercise(:mysql)
  def test_sqlite = exercise(:sqlite)

  private

  def exercise(name)
    Dir.mktmpdir do |dir|
      @dir = dir
      @name = name
      setup_files
      expected = isolated { |url| run_npm(url) }
      actual = isolated { |url| run_ruby(url) }
      assert_equal expected, actual
      assert_equal %w[a b], actual.last
      assert_equal 2, actual.first.size
    end
  end

  def setup_files
    File.write(File.join(@dir, '002.sql'), "INSERT INTO checks_table (id) VALUES ('b');")
    File.write(File.join(@dir, '001.sql'), <<~SQL)
      CREATE TABLE checks_table (id VARCHAR(40) PRIMARY KEY);
      INSERT INTO checks_table (id) VALUES ('a');
    SQL
    File.write(File.join(@dir, 'ignored.txt'), 'invalid')
  end

  def isolated(&)
    name = "test#{SecureRandom.hex(10)}"
    return yield File.join(@dir, "#{name}.db") if @name == :sqlite

    url = URI(ENV.fetch("MOLECULE_TEST_#{@name.upcase}_URL"))
    raise 'Local migration tests only' unless %w[localhost 127.0.0.1].include?(url.host)

    temporary_database(url, name, &)
  end

  def temporary_database(url, name)
    admin = @sql::Pool.new(@name, url.to_s)
    admin.query("CREATE DATABASE #{name}")
    begin
      url.path = "/#{name}"
      yield url.to_s
    ensure
      admin.query("DROP DATABASE #{name}")
      admin.close
    end
  end

  def run_npm(url)
    path = File.expand_path('../reference/migrations.mjs', __dir__)
    _, _, status = Open3.capture3({ ENV_KEYS.fetch(@name) => url }, 'node', path, @name.to_s, @dir)
    assert status.success?, "Published #{@name} migrations failed"

    pool = @sql::Pool.new(@name, url)
    snapshot(pool)
  ensure
    pool&.close
  end

  def run_ruby(url)
    pool = @sql.install(@name, url)
    2.times { @database.run_migrations(@dir, namespace: 'demo') }
    snapshot(pool)
  ensure
    pool&.close
  end

  def snapshot(pool)
    files = pool.query('SELECT file FROM _molecule_migrations ORDER BY file')[:rows]
    ids = pool.query('SELECT id FROM checks_table ORDER BY id')[:rows]
    [files.map { |row| row['file'] }, ids.map { |row| row['id'] }]
  end
end
