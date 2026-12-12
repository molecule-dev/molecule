# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/drug_database/rxnorm'
require_relative '../lib/molecule/providers/nutrition_database/open_food_facts'

class HealthDataTest < Minitest::Test
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/health_data.mjs'))
  raise 'Published health data providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  RXNORM_METHODS = {
    'searchDrug' => :search_drug, 'getDrug' => :get_drug,
    'checkInteractions' => :check_interactions, 'getNDCs' => :get_ndcs
  }.freeze
  OFF_METHODS = {
    'searchFood' => :search_food, 'getFoodByBarcode' => :get_food_by_barcode, 'getFood' => :get_food
  }.freeze

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, headers:, timeout:, **options)
    assert_equal @expected_timeout, timeout
    assert_equal 'text', options.fetch(:responseType)
    @calls << [url, headers.transform_keys(&:to_sym)]
    build_response(@replies.shift || { status: 200, body: {} })
  end

  def build_response(reply)
    status = reply[:status] || 200
    response = { status:, data: JSON.generate(reply[:body] || {}), headers: reply[:headers] || {} }
    return response if status.between?(200, 299)

    raise Molecule::HTTP::Error.new('failure', request: {}, response:)
  end

  def test_rxnorm
    @expected_timeout = 2500
    provider = Molecule::Providers::DrugDatabase::RxNorm.new(baseUrl: 'https://rxnav.example.test/REST/', timeout: 2500)
    REF.fetch(:rxnorm).each { |row| verify_rxnorm(provider, row) }
  end

  def test_open_food_facts
    @expected_timeout = 3200
    provider = Molecule::Providers::NutritionDatabase::OpenFoodFacts.new(
      baseUrl: 'https://off.example.test', userAgent: 'TestApp/2.0 (test@example.test)', timeout: 3200
    )
    REF.fetch(:openFoodFacts).each { |row| verify_off(provider, row) }
  end

  private

  def verify_rxnorm(provider, row)
    @calls = []
    @replies = row.fetch(:replies).dup
    actual = call_rxnorm(provider, row)
    assert_equal row.fetch(:calls), @calls
    assert_equal row.fetch(:outcome), actual
  end

  def call_rxnorm(provider, row)
    { result: provider.public_send(RXNORM_METHODS.fetch(row.fetch(:op)), *row.fetch(:args)) }
  rescue Molecule::Providers::DrugDatabase::RxNormHttpError => e
    { error: e.message, status: e.status }
  end

  def verify_off(provider, row)
    @calls = []
    @replies = [row.fetch(:reply)]
    actual = call_off(provider, row)
    assert_equal row.fetch(:calls), @calls
    assert_equal row.fetch(:outcome), actual
  end

  def call_off(provider, row)
    { result: provider.public_send(OFF_METHODS.fetch(row.fetch(:op)), *row.fetch(:args)) }
  rescue Molecule::Providers::NutritionDatabase::OpenFoodFactsRateLimitedError => e
    { error: e.message, code: e.code, retryAfterSeconds: e.retry_after_seconds }
  rescue Molecule::Providers::NutritionDatabase::OpenFoodFactsHttpError => e
    { error: e.message, status: e.status }
  end
end
