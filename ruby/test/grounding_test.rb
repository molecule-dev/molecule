# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

class GroundingTest < Minitest::Test
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/grounding.mjs'))
  raise 'Published OCR and RAG providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_ocr = compare(:ocr)
  def test_retrieval = compare(:retrieval)

  private

  def compare(group)
    cases = REF.fetch(group)
    results = execute(cases)
    assert_equal cases.size, results.size
    cases.zip(results).each do |item, actual|
      assert_equal item[:calls], actual[:calls]
      assert_equal item.slice(:outcome), actual.slice(:outcome)
    end
  end

  def execute(cases)
    inputs = cases.map { |item| item[:scenario] }
    raw, status = Open3.capture2(RbConfig.ruby, File.join(__dir__, 'reference/grounding.rb'),
                                 stdin_data: JSON.generate(inputs))
    assert_predicate status, :success?
    JSON.parse(raw, symbolize_names: true)
  end
end
