# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/structured/completion'

class StructuredTest < Minitest::Test
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/structured.mjs'))
  raise 'Published structured providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_classification = compare(:classification)
  def test_decisions = compare(:decisions)

  def test_objects
    REF[:objects].each do |text, expected|
      actual = Molecule::Providers::Structured::ObjectReader.extract(text)
      expected.nil? ? assert_nil(actual) : assert_equal(expected, actual)
    end
  end

  private

  def compare(group)
    cases = REF.fetch(group)
    results = execute(cases)
    assert_equal cases.size, results.size
    cases.zip(results).each do |item, actual|
      assert_equal item[:calls], actual[:calls]
      assert_equal item[:outcome], actual[:outcome]
    end
  end

  def execute(cases)
    inputs = cases.map { |item| item.slice(:reply, :config, :input) }
    raw, status = Open3.capture2(RbConfig.ruby, File.join(__dir__, 'reference/structured.rb'),
                                 stdin_data: JSON.generate(inputs))
    assert_predicate status, :success?
    JSON.parse(raw, symbolize_names: true)
  end
end
