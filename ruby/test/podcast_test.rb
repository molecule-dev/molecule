# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/feeds/podcast'

class PodcastTest < Minitest::Test
  API = Molecule::Feeds::Podcast
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/podcast.mjs'))
  raise 'Published podcast serializer unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_handler
    REF[:rows].each do |row|
      loader = ->(id) { row[:data] if id == 'ok' }
      handler = API.create_podcast_feed_handler(load: loader, serializer_options: row[:options])
      actual = handler.call(params: { id: row[:id] })
      assert_equal row[:result], JSON.parse(JSON.generate(actual), symbolize_names: true)
    end
  end

  def test_utilities
    REF[:checks].each do |row|
      method = row[:method].gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
      assert_equal row[:result], invoke(method, row[:value])
    end
  end

  def invoke(method, value)
    API.public_send(method, value)
  rescue RangeError => e
    e.message
  end
end
