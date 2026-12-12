# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class HostedDeliveryTest < Minitest::Test
  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hosted-delivery.mjs'))
  raise 'Published delivery providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  METHODS = { 'getPublicKey' => :public_key, 'fetchPublicKey' => :fetch_public_key,
              'sendMany' => :send_many, 'generateVapidKeys' => :generate_vapid_keys,
              'getSupportedLanguages' => :get_supported_languages, 'getUsage' => :get_usage }.freeze

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def post(url, body, headers:, timeout:, **options)
    assert_equal 'text', options[:responseType]
    assert_equal 'error', options[:redirect]
    assert_equal @timeout, timeout
    @calls << [url, 'POST', headers.transform_keys(&:to_sym), body]
    { status: @row[:status], data: @row[:text] }
  end

  def error_info(error)
    if error.is_a?(Hosted::PushServiceError)
      return { message: error.message, statusCode: error.status_code, headers: error.headers, body: error.body }
    end

    { message: error.message, status: error.status, errorKey: error.error_key }.compact
  end

  def outcome(provider, method, *)
    result = provider.public_send(METHODS.fetch(method, method), *)
    result[:characterLimit] = result[:characterLimit].to_s if method == 'getUsage'
    if method == 'sendMany'
      result.each { |item| item[:error] = error_info(item[:error]) if item[:error] }
    end
    { result: }
  rescue Hosted::ServiceError, Hosted::PushServiceError => e
    error_info(e)
  end

  def verify(slot, timeout)
    @timeout = timeout
    type, factory = Hosted::FACTORIES.fetch("#{slot}-molecule")
    assert_equal slot, type
    compare(slot, factory.call.class)
  end

  def compare(slot, klass)
    REF.fetch(slot).each do |row|
      @calls = []
      @row = row
      provider = klass.new(**row[:settings])
      assert_equal(row[:outcomes], row[:steps].map { |step| outcome(provider, *step) })
      assert_equal row[:calls], @calls
    end
  end

  def test_push = verify(:'push-notifications', 15_000)
  def test_translation = verify(:'ai-translation', 120_000)
end
