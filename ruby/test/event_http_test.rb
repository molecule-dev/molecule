# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'timeout'
require_relative '../lib/molecule/providers/notifications'

class EventHttpTest < Minitest::Test
  P = Molecule::Providers

  def test_exchange
    Timeout.timeout(25) do
      Open3.popen2('node', File.join(__dir__, 'reference/event-http.mjs')) do |input, output, worker|
        configure(JSON.parse(output.gets, symbolize_names: true))
        exercise
        input.close
        result = JSON.parse(output.gets)
        assert worker.value.success?
        compare_requests(result)
      end
    end
  end

  def test_missing
    assert_equal 'Webhook URL not configured.', P::WebhookNotifications.new(url: '').deliver({}).fetch(:error)
    assert_equal 'Slack webhook URL not configured.',
                 P::SlackNotifications.new(webhook_url: '').deliver({}).fetch(:error)
    assert_nil P::HttpAnalytics.new(url: '').track(name: 'skipped')
    assert_nil P::HttpActivity.new(url: '').record({})
  end

  private

  def compare_requests(result)
    assert_equal 10, result.fetch('events').size
    assert_equal result.fetch('expected'), result.fetch('events')
    assert_equal result.fetch('results'), JSON.parse(JSON.generate(@results))
  end

  def configure(data)
    @url = data.fetch(:url)
    @secret = data.fetch(:secret)
    @item = data.fetch(:item)
    @results = []
  end

  def exercise
    ['', '/error'].each do |suffix|
      @results << P::SlackNotifications.new(webhook_url: "#{@url}/slack#{suffix}").deliver(@item)
      @results << P::WebhookNotifications.new(url: "#{@url}/webhook#{suffix}", secret: @secret).deliver(@item)
    end
    analytics
    P::HttpActivity.new(url: "#{@url}/activity", token: @secret, app_id: 'test').record(@item)
  end

  def analytics
    provider = P::HttpAnalytics.new(url: "#{@url}/analytics", source: 'test')
    provider.identify(userId: 'example')
    provider.track(name: 'event')
    provider.page(path: '/')
    provider.group('team')
    capture = ->(error) { @results << error.message }
    P::HttpAnalytics.new(url: "#{@url}/analytics/error", on_error: capture).track(name: 'error')
  end
end
