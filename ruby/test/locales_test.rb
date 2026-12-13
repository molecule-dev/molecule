# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule'

class LocalesTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/locales.mjs'))
  raise 'Failed to load published locales' unless status.success?

  PUBLISHED = JSON.parse(output, freeze: true)
  Molecule::Locales::FILES.each_key do |package|
    define_method("test_#{package.tr('-', '_')}") do
      expected = PUBLISHED.fetch("@molecule/api-locales-#{package}")
      refute_empty expected.fetch('en')
      assert_equal expected, Molecule::Locales.load(package)
    end
  end

  def test_complete_inventory
    assert_equal PUBLISHED.keys.sort, Molecule::Locales::FILES.keys.map { |key| "@molecule/api-locales-#{key}" }.sort
    assert_raises(KeyError) { Molecule::Locales.load('../contract') }
  end
end
