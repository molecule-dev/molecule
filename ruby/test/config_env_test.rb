# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/config_env'

class ConfigEnvTest < Minitest::Test
  def test_environment
    raw, status = Open3.capture2('node', File.join(__dir__, 'reference/config_env.mjs'))
    assert status.success?
    fixture = JSON.parse(raw)
    @provider = Molecule::Providers::ConfigEnv.new(fixture.fetch('env'))
    compare(fixture)
  end

  def compare(fixture)
    trace = %w[MISSING EMPTY BOOL].flat_map { |key| lookup(key) }
    fixture.fetch('values').each { |value| trace << set(value) }
    assert_equal fixture.fetch('trace'), trace
    snapshot = @provider.get_all
    @provider.set('MODE', 'test')
    assert_equal fixture.fetch('snapshot'), snapshot
    validate(fixture)
  end

  def validate(fixture)
    assert_equal fixture.fetch('result'), JSON.parse(JSON.generate(@provider.validate(fixture.fetch('schema'))))
    result = @provider.validate([{ key: 'NUM', type: 'number', max: 255 }])
    assert_equal fixture.fetch('clean'), JSON.parse(JSON.generate(result))
  end

  def lookup(key)
    result = [@provider.has?(key), @provider.get(key, false)]
    result << @provider.get_required(key)
  rescue ArgumentError => e
    result << e.message
  end

  def set(value)
    @provider.set('TEST', value)
    @provider.get('TEST')
  end
end
