# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/utilities/stack_fingerprint'

class FingerprintTest < Minitest::Test
  API = Molecule::StackFingerprint
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/fingerprint.mjs'))
  raise 'Published fingerprint unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)

  def test_parse
    custom = { pathNormalizers: [:upcase.to_proc, ->(path) { "prefix/#{path}" }] }
    REF[:rows].each { |row| compare_frames(row, custom) }
  end

  def compare_frames(row, custom)
    parsed = API.parse_stack_frames(row[:stack])
    assert_equal row[:parsed], parsed
    assert_equal(row[:normalized], parsed.map { |frame| API.normalize_frame(frame) })
    assert_equal(row[:custom], parsed.map { |frame| API.normalize_frame(frame, custom) })
  end

  def test_group
    REF[:cases].each do |row|
      options = row[:options]
      REF[:inputs].zip(row[:hashes]).each do |input, hash|
        assert_equal hash, API.fingerprint_error(input, options)
      end
      assert_equal row[:groups], API.group_errors(REF[:inputs].each, options)
    end
  end
end
