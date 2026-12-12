# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers/mixpanel'

class MixpanelTest < Minitest::Test
  def setup
    @requests = []
    @adapter = Molecule::Providers::Mixpanel.new(token: 'fixture', host: 'analytics.invalid', group_type: 'team',
                                                 http: method(:record))
  end

  def record(method, url, json:)
    assert_equal :post, method
    assert_equal 'analytics.invalid', URI(url).host
    assert_equal 1, json.length
    @requests << { endpoint: URI(url).path, data: json.first }
    raise 'unavailable' if json.first[:event] == 'failed'

    Struct.new(:body).new('1')
  end

  def reference
    output, warning, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                             File.join(__dir__, 'reference/mixpanel.mjs'), unsetenv_others: true)
    assert status.success?, warning
    assert_includes warning, 'MIXPANEL_TOKEN'
    JSON.parse(output)
  end

  def test_projection
    expected = reference
    exercise
    failure = assert_raises(RuntimeError) { @adapter.track(name: 'failed') }
    assert_equal expected.fetch('error'), failure.message
    disabled
    assert_equal expected.fetch('requests'), JSON.parse(JSON.generate(@requests))
  end

  def exercise
    @adapter.identify(user_id: 'id', email: 'a@example.org', name: 'Ana', traits: { flag: false, '$name': 'custom' })
    @adapter.track(name: 'hit', user_id: 'user', anonymous_id: 'anon',
                   timestamp: Time.iso8601('2025-01-02T03:04:05.987Z'), properties: { n: 2 })
    @adapter.track(name: 'guest', anonymous_id: 'guest')
    @adapter.track(name: 'override', properties: { distinct_id: 'manual', time: 12_345 })
    pages_and_groups
  end

  def pages_and_groups
    @adapter.page(anonymous_id: 'anon', name: 'home', category: 'visit', url: 'https://example.org/', path: '/',
                  referrer: 'source', properties: { page_name: 'start' })
    @adapter.page({})
    @adapter.group('g', score: 22)
    @adapter.group('g')
    assert_nil @adapter.flush
  end

  def disabled
    assert_output('', /MIXPANEL_TOKEN/) do
      adapter = Molecule::Providers::Mixpanel.new(token: '', http: method(:record))
      adapter.track(name: 'disabled')
      adapter.group('g')
      adapter.page({})
      adapter.identify(user_id: 'none')
      adapter.flush
    end
  end
end
