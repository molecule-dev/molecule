# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/text_overlap'

class TextOverlapTest < Minitest::Test
  API = Molecule::Providers::TextOverlap

  def test_attribution
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/text_overlap.mjs'))
    assert status.success?
    compare(JSON.parse(output, symbolize_names: true))
  end

  def compare(fixture)
    fixture.fetch(:values).each do |text, words, triples, pairs|
      assert_equal words, API.words(text)
      assert_equal triples, API.shingles(words)
      assert_equal pairs, API.shingles(words, 2)
    end
    provider = API.new
    fixture.fetch(:cases).each { |input, expected| assert_equal expected, provider.attribute(input) }
  end
end
