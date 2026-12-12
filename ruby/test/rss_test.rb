# frozen_string_literal: true

require 'minitest/autorun'
require 'minitest/mock'
require 'open3'
require_relative '../lib/molecule/feeds/rss'

class RssTest < Minitest::Test
  API = Molecule::Feeds::Rss
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/rss.mjs'))
  raise 'Published feed serializer unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def serialize(row)
    Time.stub(:now, Time.at(1_700_000_000)) { API.serialize_feed(row[:data], row[:format], row[:options]) }
  rescue Molecule::Feeds::FeedSerializeError => e
    [e.format, e.message]
  end

  def test_serializers
    REF[:rows].each do |row|
      assert_equal row[:result], serialize(row), row[:format]
    end
  end

  def test_utilities
    REF[:utils].each do |method, value, expected|
      name = method.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
      actual = API.public_send(name, value)
      expected.nil? ? assert_nil(actual) : assert_equal(expected, actual)
    end
  end

  def test_handlers
    REF[:traces].each do |trace|
      @loads = 0
      @errors = 0
      results = exercise(trace[:cacheTtlMs])
      assert_equal trace[:loads], @loads
      assert_equal trace[:errors], @errors
      trace[:results].zip(results) { |expected, actual| assert_equal expected, actual }
    end
  end

  def load_feed
    @loads += 1
    REF[:full]
  end

  def exercise(ttl)
    hook = ->(_) { @errors += 1 }
    handler = API.create_feed_handler(load_feed: method(:load_feed), cache_ttl_ms: ttl, on_error: hook,
                                      extensions: { xml: 'rss-2.0' })
    results = %w[RSS xml atom json bogus].flat_map do |extension|
      result = handler.call(extension:)
      [result, handler.call(extension:, ifNoneMatch: result[:headers]['ETag'])]
    end
    results << API.create_feed_handler(load_feed: -> {}, on_error: hook).call(extension: 'rss')
    JSON.parse(JSON.generate(results), symbolize_names: true)
  end
end
