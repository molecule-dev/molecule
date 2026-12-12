# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/feeds/parser'

class FeedParserTest < Minitest::Test
  API = Molecule::Feeds::Parser
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/feed-parser.mjs'))
  raise 'Published feed parser unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def parse(row)
    API.parse_feed(row[:body], row[:options])
  rescue Molecule::Feeds::FeedParseError => e
    { error: e.message, format: e.format }.compact
  end

  def test_parse
    REF[:rows].each_with_index do |row, i|
      assert_equal [row[:detected]], [API.detect_feed_format(row[:body])]
      assert_equal row[:result], parse(row), "row #{i}"
    end
  end

  def test_sanitize
    REF[:html].each { |value, expected| assert_equal expected, API.sanitize_html(value) }
  end

  def test_doctype
    assert_raises(Molecule::Feeds::FeedParseError) { API.parse_feed('<!DOCTYPE rss><rss/>') }
  end
end
