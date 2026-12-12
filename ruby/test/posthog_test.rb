# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'time'
require 'open3'
require_relative '../lib/molecule/providers/posthog'

class PosthogTest < Minitest::Test
  Provider = Molecule::Providers::PostHog

  class Recorder
    attr_reader :events

    def initialize
      @events = []
    end

    def capture(fields)
      fields[:timestamp] = fields[:timestamp].iso8601(3) if fields.key?(:timestamp)
      events << ['capture', fields.transform_keys(distinct_id: :distinctId)]
    end

    def identify(fields) = events << ['identify', fields.transform_keys(distinct_id: :distinctId)]

    def group_identify(fields)
      events << ['groupIdentify', fields.transform_keys(group_type: :groupType, group_key: :groupKey)]
    end

    def flush = events << ['flush', nil]
    def shutdown = events << ['shutdown', nil]
  end

  def test_projection
    client = Recorder.new
    exercise(Provider.new(client:, group_type: 'team'))
    default = Provider.new(client:)
    default.group('default')
    default.shutdown
    compare(client.events)
  end

  def compare(events)
    actual = JSON.parse(JSON.generate(events))
    expected = reference
    assert_equal expected.length, actual.length
    expected.each_with_index { |call, i| assert_equal call, actual[i] }
  end

  def test_missing_key
    assert_output('', /POSTHOG_API_KEY/) { exercise(Provider.new(api_key: '')) }
  end

  def reference
    output, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                           File.join(__dir__, 'reference/posthog.mjs'), unsetenv_others: true)
    assert status.success?, error
    JSON.parse(output)
  end

  def exercise(provider)
    provider.identify(user_id: 'id', email: 'a@example.org', name: 'Ana', traits: { flag: false, name: 'custom' })
    provider.identify(user_id: 'guest')
    provider.track(name: 'hit', user_id: 'user', anonymous_id: 'anon',
                   timestamp: Time.iso8601('2025-01-02T03:04:05.987Z'), properties: { n: 2 })
    provider.track(name: 'guest', anonymous_id: 'guest')
    provider.track(name: 'unknown')
    pages_and_groups(provider)
  end

  def pages_and_groups(provider)
    provider.page(anonymous_id: 'anon', name: 'home', category: 'visit', url: 'https://example.org/', path: '/',
                  referrer: 'source', properties: { page_name: 'start' })
    provider.page({})
    provider.group('g', score: 22)
    provider.group('g')
    provider.reset
    provider.flush
  end
end
