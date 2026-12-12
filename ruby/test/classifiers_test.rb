# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class ClassifiersTest < Minitest::Test
  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/classifiers.mjs'))
  raise 'Published classifiers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def post(url, body, headers:, timeout:, **options)
    assert_equal 'text', options[:responseType]
    assert_equal 30_000, timeout
    @calls << [url, 'POST', headers.transform_keys(&:to_sym), body, options[:redirect]]
    { status: @row[:status], headers: { 'retry-after' => '0.3' }, data: @row[:text] }
  end

  def outcome(provider, image, options)
    result = image ? provider.check_image("\x00\x08\xff".b, options) : provider.check('sample', options)
    { result: }
  rescue Hosted::ServiceError => e
    delay = e.retry_after_seconds if e.is_a?(Hosted::BrokerError)
    { message: e.message, status: e.status, errorKey: e.error_key, retryAfterSeconds: delay }.compact
  end

  def compare(name)
    slot, factory = Molecule::Providers::FACTORIES.fetch("content-moderation-#{name}")
    assert_equal :'content-classifier', slot
    assert_equal name, factory.call.name
    klass = factory.call.class
    REF.fetch(name.to_sym).each { |row| verify(klass, row) }
  end

  def verify(klass, row)
    @calls = []
    @row = row
    provider = klass.new(**row[:settings])
    assert_equal row[:outcome], outcome(provider, row[:image], row[:options])
    assert_equal row[:calls], @calls
  end

  def test_openai = compare('openai')
  def test_molecule = compare('molecule')
end
