# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require 'securerandom'

class SqlTest < Minitest::Test
  def setup
    require_relative '../../lib/molecule/providers/sql/store'
    @table = "contract#{SecureRandom.hex(8)}"
    @api = Molecule::Database
  end

  def teardown
    @pool&.close
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_postgresql = exercise(:postgresql)
  def test_sqlite = exercise(:sqlite)
  def test_mysql = exercise(:mysql)

  private

  def reference(name)
    path = File.expand_path('../reference/sql.mjs', __dir__)
    output, _, status = Open3.capture3('node', path, name.to_s, @table)
    assert status.success?, "Published #{name} contracts failed"

    JSON.parse(output, symbolize_names: true)
  end

  def exercise(name)
    fixture = reference(name)
    install(name)
    @api.query(fixture.fetch(:ddl))
    begin
      compare(fixture)
      transactions(fixture)
    ensure
      @api.query("DROP TABLE #{@table}")
    end
  end

  def install(name)
    url = name == :sqlite ? ':memory:' : ENV.fetch("MOLECULE_TEST_#{name.upcase}_URL")
    @pool = Molecule::Providers::Sql::Pool.new(name, url)
    @api.pool = @pool
    @api.store = Molecule::Providers::Sql::Store.new(@pool)
  end

  def compare(fixture)
    fixture.fetch(:ops).zip(fixture.fetch(:results)).each do |(operation, *args), expected|
      method = operation.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
      result = invoke(method, args)
      assert_equal [expected], JSON.parse(JSON.generate([result]), symbolize_names: true), "#{operation} #{args}"
    end
  end

  def invoke(method, args)
    @api.public_send(method, @table, *args)
  rescue ArgumentError => e
    e.message
  end

  def transactions(fixture)
    data = fixture[:ops][1][1]
    check_rollback(data)
    assert_equal fixture[:rolled], @api.count(@table)
    @api.with_transaction { @api.create(@table, data) }
    assert_equal fixture[:committed], @api.count(@table)
  end

  def check_rollback(data)
    error = assert_raises(RuntimeError) do
      @api.with_transaction do
        @api.create(@table, data)
        raise 'abort'
      end
    end
    assert_equal 'abort', error.message
  end
end
