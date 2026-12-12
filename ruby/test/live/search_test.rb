# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../../lib/molecule/providers/search/meilisearch'
require_relative '../../lib/molecule/providers/search/typesense'

class SearchTest < Minitest::Test
  Search = Molecule::Providers::Search

  def test_sqlite
    require_relative '../../lib/molecule/providers/search/sqlite'
    require_relative '../../lib/molecule/providers/sql/pool'
    pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = pool
    exercise('sqlite', Search::Sqlite.new)
  ensure
    pool&.close
    %i[database datastore].each { |slot| Molecule::Bond.unexpect_bond(slot) }
    Molecule::Bond.reset
  end

  def test_postgres
    pool = postgres_pool
    Molecule::Database.pool = pool
    prefix = "ref#{SecureRandom.hex(5)}_"
    exercise('postgres', Search::Postgres.new(prefix:))
  ensure
    pool&.query("DROP TABLE IF EXISTS #{prefix}schema_meta")
    pool&.close
    %i[database datastore].each { |slot| Molecule::Bond.unexpect_bond(slot) }
    Molecule::Bond.reset
  end

  def test_meilisearch
    exercise('meilisearch', Search::Meilisearch.new)
  end

  def test_typesense
    exercise('typesense', Search::Typesense.new)
  end

  private

  def postgres_pool
    require_relative '../../lib/molecule/providers/search/postgres'
    require_relative '../../lib/molecule/providers/sql/pool'
    Molecule::Providers::Sql::Pool.new(:postgresql, ENV.fetch('MOLECULE_TEST_POSTGRESQL_URL'))
  end

  def exercise(name, provider)
    index = "ruby#{SecureRandom.hex(8)}"
    fixture = reference(name, index)
    provider.create_index(index, fixture[:seq].first.last)
    begin
      compare(index, provider, fixture)
    ensure
      provider.delete_index(index)
    end
  end

  def reference(name, index)
    path = File.expand_path('../reference/search.mjs', __dir__)
    output, _, status = Open3.capture3('node', path, name, "npm#{index}")
    assert status.success?, "Published #{name} comparison failed"
    JSON.parse(output, symbolize_names: true)
  end

  def compare(index, provider, fixture)
    fixture.fetch(:seq).zip(fixture.fetch(:results)).each do |(operation, *args), expected|
      method = operation.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
      result = invoke(provider, method, index, args)
      assert_equal [expected], JSON.parse(JSON.generate([result]), symbolize_names: true), "#{operation} #{args}"
    end
  end

  def invoke(provider, method, index, args)
    result = provider.public_send(method, index, *args)
    assert_operator result.delete(:processingTimeMs), :>=, 0 if method == 'search'
    result
  rescue ArgumentError, RangeError => e
    e.message
  end
end
