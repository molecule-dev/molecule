# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'json'
require_relative '../lib/molecule/utilities/proxy_agent'

class ProxyAgentTest < Minitest::Test
  ProxyAgent = Molecule::Utilities::ProxyAgent
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/proxy_agent.mjs'))
  raise 'Published proxy-agent package unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def teardown
    ProxyAgent.reset_proxy_agents
  end

  def test_proxy_agent
    REF.each do |scenario|
      ProxyAgent.reset_proxy_agents
      env = scenario.fetch(:env).transform_keys(&:to_s)
      scenario.fetch(:rows).each { |row| verify_row(env, row) }
    end
  end

  private

  def verify_row(env, row)
    url = row.fetch(:url)
    assert_nullable(row[:proxyUrl], ProxyAgent.get_proxy_url(url, env:))
    assert_equal row[:proxied], ProxyAgent.should_proxy?(url, env:)
    verify_agents(env, url, row)
  end

  def verify_agents(env, url, row)
    first = ProxyAgent.get_proxy_agent(url, env:)
    second = ProxyAgent.get_proxy_agent(url, env:)
    no_ka = ProxyAgent.get_proxy_agent(url, keepAlive: false, env:)
    assert_equal row[:sameInstance], !first.nil? && first.equal?(second)
    assert_equal row[:diffKeepAlive], !first.nil? && !first.equal?(no_ka)
    verify_agent_key(env, url, row[:agentKey])
  end

  def verify_agent_key(env, url, expected)
    agents = ProxyAgent.get_proxy_agents(url, env:)
    actual = agents ? agents.keys.first.to_s : nil
    assert_nullable(expected, actual)
  end

  def assert_nullable(expected, actual)
    expected.nil? ? assert_nil(actual) : assert_equal(expected, actual)
  end
end
