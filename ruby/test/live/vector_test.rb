# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'securerandom'
require 'open3'
require_relative '../../lib/molecule/providers/vector/memory'
require_relative '../../lib/molecule/providers/vector/chroma'
require_relative '../../lib/molecule/providers/vector/pgvector'

class VectorTest < Minitest::Test
  Vector = Molecule::Providers::Vector
  NAME = 'items'

  def setup
    @prefix = "test#{SecureRandom.hex(6)}_"
  end

  def test_memory
    exercise(Vector::Memory.new)
  end

  def test_pgvector
    url = ENV.fetch('MOLECULE_TEST_POSTGRESQL_URL')
    exercise(Vector::Pgvector.new(url:, prefix: @prefix))
    exchange
  ensure
    @store&.destroy
    PG.connect(url) { |db| db.exec("DROP TABLE IF EXISTS #{db.quote_ident("#{@prefix}collections")}") }
  end

  def test_chroma
    exercise(Vector::Chroma.new(prefix: @prefix))
    exchange
  end

  private

  def reference(mode)
    path = File.expand_path('../reference/vector.mjs', __dir__)
    output, _, status = Open3.capture3('node', path, @store.name, @prefix, mode)
    assert status.success?, "Published #{@store.name} reference failed (#{mode})"
    JSON.parse(output, symbolize_names: true)
  end

  def exercise(store)
    @store = store
    fixture = reference('write')
    @records = fixture.fetch(:records)
    fixture.fetch(:out).each { |metric, data| compare(metric.to_s, data) }
  end

  def compare(metric, data)
    @store.create_collection(name: NAME, dimension: 2, metric:)
    begin
      @store.upsert(collection: NAME, records: @records)
      data.fetch(:ops).zip(data.fetch(:results)).each do |(operation, params), expected|
        actual = run_operation(operation, params)
        assert_equal [expected], [normalize(actual)], "#{@store.name} #{metric} #{operation} #{params}"
      end
    ensure
      @store.delete_collection(NAME)
    end
  end

  def run_operation(operation, params)
    return @store.list_collections if operation == 'listCollections'
    return @store.create_collection(**params) if operation == 'createCollection'

    @store.public_send(operation, **params)
  rescue RuntimeError => e
    e.message
  end

  def normalize(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def exchange
    @store.create_collection(name: NAME, dimension: 2)
    @store.upsert(collection: NAME, records: @records.take(1))
    row = reference('read')
    assert_equal @records.take(1), row.dig(:out, :fetched)
    assert_equal [@records[1]], normalize(@store.fetch(collection: NAME, ids: ['b']))
  ensure
    @store.delete_collection(NAME)
  end
end
