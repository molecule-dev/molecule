# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require 'stringio'
require_relative '../lib/molecule/providers/csv/provider'

class CsvTest < Minitest::Test
  API = Molecule::Providers::Csv
  TABLE = 'samples'
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/csv.mjs'))
  raise 'Published CSV reference failed' unless status.success?

  REF = JSON.parse(raw)

  def setup
    require_relative '../lib/molecule/providers/sql/store'
    @pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    @pool.query(REF.fetch('ddl'))
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(@pool)
    @provider = API::Provider.new(max_export_rows: 3)
  end

  def teardown
    @pool.close
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_formats
    assert_equal REF.fetch('parsed'), API::Codec.parse_csv(REF.fetch('input'))
    REF.fetch('formats').each do |rows, csv, xml|
      assert_equal csv, API::Codec.format_csv(rows, nil, ';')
      assert_equal xml, API::Codec.format_excel(rows)
    end
  end

  def test_round_trip
    progress = []
    result = @provider.import_csv(TABLE, stream, mapping: { 'heading' => 'title' }, batchSize: 2,
                                                 skipDuplicates: true, validateRow: ->(row) { row['title'] != 'skip' },
                                                 onProgress: ->(entry) { progress << entry })
    assert_equal REF.fetch('progress'), json(progress)
    compare_job(result)
    compare_result('extra', @provider.import_json(TABLE, REF.fetch('rows')))
    exports
  end

  def test_bounds
    [API::Provider.new(max_import_rows: 1), API::Provider.new(max_import_bytes: 4)].each_with_index do |provider, i|
      [stream, REF.fetch('input')].each do |data|
        error = assert_raises(ArgumentError) { provider.import_csv(TABLE, data) }
        assert_equal REF.fetch('limits')[i], error.message
      end
    end
    assert_empty @provider.export_json(TABLE)
  end

  private

  def stream = StringIO.new(REF.fetch('input').b)
  def json(value) = JSON.parse(JSON.generate(value))

  def compare_result(key, result)
    assert_match(/\A[\da-f-]{36}\z/, result[:jobId])
    assert_equal REF.fetch(key).except('jobId'), json(result.except(:jobId))
  end

  def compare_job(result)
    compare_result('imported', result)
    status = API::Provider.new.get_job_status(result.fetch(:jobId))
    assert_equal REF.fetch('status').fetch('status'), status[:status]
    assert_equal result, status[:result]
    assert_equal REF.fetch('pending'), json(@provider.get_job_status('missing'))
  end

  def exports
    query = JSON.parse(JSON.generate(REF.fetch('query')), symbolize_names: true)
    assert_equal REF.fetch('json'), @provider.export_json(TABLE, query)
    assert_equal REF.fetch('csv').b, @provider.export_csv(TABLE, query)
    assert_equal REF.fetch('xml').b, @provider.export_excel(TABLE, query)
  end
end
