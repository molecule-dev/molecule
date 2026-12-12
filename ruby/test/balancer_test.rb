# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/balancer'

class BalancerTest < Minitest::Test
  def test_rotation
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/balancer.mjs'))
    assert_predicate status, :success?
    JSON.parse(output, symbolize_names: true).each do |trace|
      adapter = Molecule::Providers::Balancer.new(failure_cooldown_ms: trace.fetch(:failureCooldownMs, 10_000),
                                                  now: -> { @time })
      trace.fetch(:events).each { |event| compare_pick(adapter, event) }
    end
  end

  private

  def compare_pick(adapter, event)
    @time = event.fetch(:now)
    name = event.fetch(:op).gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    actual = adapter.public_send(name, *event.fetch(:args))
    event[:value].nil? ? assert_nil(actual) : assert_equal(event[:value], actual, name)
  rescue ArgumentError => e
    assert_equal event.fetch(:value), e.message
  end
end
