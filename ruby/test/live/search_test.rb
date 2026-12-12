# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../../lib/molecule/providers/search/meilisearch'
require_relative '../../lib/molecule/providers/search/typesense'

class SearchTest < Minitest::Test
  Search = Molecule::Providers::Search

  def test_meilisearch
    exercise('meilisearch', Search::Meilisearch.new)
  end

  def test_typesense
    exercise('typesense', Search::Typesense.new)
  end

  private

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
