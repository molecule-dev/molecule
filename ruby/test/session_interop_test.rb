# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/rails/tokens'

class SessionInteropTest < Minitest::Test
  def test_npm
    key = new_key
    secret = SecureRandom.hex(32)
    issuers = adapters(key, secret)
    tokens = issuers.transform_values { |issuer| issuer.issue('user', 'device') }
    expected = reference(tokens.merge(rsa: key.to_pem, public: key.public_to_pem, secret:))
    issuers.each { |alg, issuer| compare_tokens(issuer, tokens.fetch(alg), expected.fetch(alg)) }
  end

  def test_keys
    assert_raises(ArgumentError) { Molecule::Tokens.new(private_key: OpenSSL::PKey::RSA.generate(1024).to_pem) }
    assert_raises(ArgumentError) { Molecule::Tokens.new(secret: 'short') }
  end

  private

  def adapters(key, secret)
    { 'RS256' => Molecule::Tokens.new(private_key: key.to_pem),
      'HS256' => Molecule::Tokens.new(secret:) }
  end

  def new_key = OpenSSL::PKey::RSA.generate(2048)

  def reference(input)
    path = File.join(__dir__, 'reference/tokens.mjs')
    output, status = Open3.capture2('node', path, stdin_data: JSON.generate(input))
    assert status.success?
    JSON.parse(output)
  end

  def compare_tokens(issuer, token, result)
    assert_equal issuer.verify(token), result.fetch('incoming')
    assert_equal result.fetch('decoded'), issuer.verify(result.fetch('token'))
    assert_nil issuer.verify(result.fetch('expired'))
    assert_nil issuer.verify(result.fetch('future'))
  end
end
