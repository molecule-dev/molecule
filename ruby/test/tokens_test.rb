# frozen_string_literal: true

require 'minitest/autorun'
require_relative '../lib/molecule/rails/tokens'

class TokensTest < Minitest::Test
  def test_signing_keys
    key = OpenSSL::PKey::RSA.generate(2048)
    rsa = Molecule::Tokens.new(private_key: key.to_pem)
    hmac = Molecule::Tokens.new(secret: SecureRandom.hex(32))
    [rsa, hmac].each { |issuer| check_signatures(issuer) }
    assert_nil rsa.verify(hmac.issue('alice', 'device'))
    assert_nil hmac.verify(rsa.issue('alice', 'device'))
  end

  def check_signatures(issuer)
    token = issuer.issue('alice', 'device')
    assert_equal 'alice', issuer.verify(token).fetch('userId')
    assert_nil issuer.verify("#{token}corrupted")
  end
end
