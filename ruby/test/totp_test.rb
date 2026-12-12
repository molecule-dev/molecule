# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/totp'

class TotpTest < Minitest::Test
  Provider = Molecule::Providers::Totp

  def test_authenticator
    provider = Provider.new
    secret = provider.generate_secret
    assert_match(/\A[A-Z2-7]{32}\z/, secret)
    refute_equal secret, provider.generate_secret
    urls = provider.get_urls(service: 'Molecule & Test', username: 'alice+test@example.test', secret: secret)
    reference = npm(urls)
    assert_equal urls.fetch(:keyUrl), reference.fetch(:ruby)
    compare(reference)
  end

  def npm(urls)
    path = File.join(__dir__, 'reference/totp.mjs')
    output, status = Open3.capture2('node', path, stdin_data: JSON.generate(urls))
    assert status.success?
    JSON.parse(output, symbolize_names: true)
  end

  def compare(reference)
    provider = Provider.new(clock: -> { reference.fetch(:epoch) })
    urls = provider.get_urls(reference.fetch(:params))
    assert_equal reference.fetch(:keyUrl), urls.fetch(:keyUrl)
    assert_equal reference.fetch(:decoded), urls.fetch(:keyUrl)
    reference.fetch(:trace).each do |params, expected|
      assert_equal expected, verify(provider, params)
    end
  end

  def verify(provider, params)
    provider.verify(params)
  rescue ArgumentError => e
    e.message
  end
end
