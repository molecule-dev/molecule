# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

class EntitlementsTest < Minitest::Test
  def test_tiers
    raw, status = Open3.capture2('node', File.join(__dir__, 'reference/entitlements.mjs'))
    assert status.success?
    expected = JSON.parse(raw).fetch('expected')
    result, status = Open3.capture2(RbConfig.ruby, File.join(__dir__, 'reference/entitlements.rb'), stdin_data: raw)
    assert status.success?
    compare_rows(expected, JSON.parse(result))
  end

  def compare_rows(expected, actual)
    assert_equal expected.size, actual.size
    expected.each_with_index { |value, index| assert_equal value, actual[index], "row #{index}" }
  end
end
