# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require 'tmpdir'
require 'securerandom'
require_relative '../lib/molecule/jwt'
require_relative '../lib/molecule/providers/jwt/web_crypto'
require_relative '../lib/molecule/providers/jwt/json_web_token'

module JwtReference
  API = Molecule::Jwt
  SECRET = SecureRandom.hex(64)
  PRIVATE, PUBLIC_KEY = API::Keys.generate
  EC_KEYS = { 'ES256' => 'prime256v1', 'ES384' => 'secp384r1', 'ES512' => 'secp521r1' }
            .transform_values { |curve| OpenSSL::PKey::EC.generate(curve) }.freeze
  ADAPTER = Molecule::Providers::JsonWebToken.new
  WEB = Molecule::Providers::WebCryptoJwt.new(secret: SECRET, expires_in_seconds: 120)
  OPTIONS = { issuer: 'example', subject: 'test', audience: %w[app server], keyid: 'v1', jwtid: 'id' }.freeze
  VERIFY = { issuer: 'example', audience: 'app', subject: 'test', complete: true }.freeze
  NOW = Time.now.to_i

  def self.keys(algorithm)
    return [SECRET, SECRET] if algorithm.start_with?('HS')
    return [PRIVATE, PUBLIC_KEY] unless algorithm.start_with?('ES')

    key = EC_KEYS.fetch(algorithm)
    [key.private_to_pem, key.public_to_pem]
  end

  def self.input
    data = { secret: SECRET, rsa: PRIVATE, public: PUBLIC_KEY, now: NOW, web: WEB.sign_async(name: 'ruby') }
    data[:tokens] = API::ALGORITHMS.to_h do |alg|
      private_key, public_key = keys(alg)
      add_ec(data, alg, private_key, public_key)
      options = OPTIONS.merge(algorithm: alg, expires_in: 604_800)
      [alg, ADAPTER.sign({ value: 123, iat: NOW }, options, private_key)]
    end
    data
  end

  def self.add_ec(data, alg, private_key, public_key)
    return unless alg.start_with?('ES')

    data[alg] = private_key
    data["#{alg}pub"] = public_key
  end

  INPUT = input
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/jwt.mjs'), stdin_data: JSON.generate(INPUT))
  raise 'Published JWT harness failed' unless status.success?

  REF = JSON.parse(output)
  Molecule::Bond.unexpect_bond(:jwt)
end

class JwtTest < Minitest::Test
  include JwtReference

  def setup
    @before = ENV.to_h
    ENV.update('JWT_ALGORITHM' => 'RS256', 'JWT_EXPIRES_TIME' => '604800')
    API.provider = ADAPTER
  end

  def teardown
    ENV.replace(@before)
    Molecule::Bond.unbond(:jwt)
  end

  def test_algorithms
    API::ALGORITHMS.each do |alg|
      expected = REF.fetch(alg)
      check_verified(alg, INPUT.fetch(:tokens).fetch(alg), expected.fetch('verified'))
      check_verified(alg, expected.fetch('signed'), expected.fetch('decoded'))
    end
  end

  def test_defaults
    ENV['JWT_PRIVATE_KEY'] = PRIVATE.gsub("\n", '\\n')
    ENV.delete('JWT_PUBLIC_KEY')
    claims = API.verify(API.sign({ value: 123 }))
    assert_equal 123, claims.fetch('value')
    assert_equal 604_800, claims.fetch('exp') - claims.fetch('iat')
  end

  def test_web
    API.provider = WEB
    ref = REF.fetch('web')
    assert_equal ref.fetch('claims'), API.verify(ref.fetch('signed'))
    assert_equal ref.fetch('verified'), API.decode(INPUT.fetch(:web))
    assert_equal 'ruby', API.verify(API.sign(name: 'ruby')).fetch('name')
  end

  def test_invalid_web
    API.provider = WEB
    assert_nil API.decode('malformed')
    assert_raises(JWT::DecodeError) { API.verify(JWT.encode({ name: 'wrong' }, SECRET, 'HS256')) }
  end

  def test_invalid_options
    errors = invalid_signatures
    options = [{ algorithms: [] }, { algorithms: ['none'] }, { subject: '' }, { issuer: [] },
               { audience: [''] }, { clock_tolerance: -1 }]
    options.each do |opts|
      errors << assert_raises(TypeError, RangeError) { ADAPTER.verify(INPUT.fetch(:web), opts, SECRET) }.message
    end
    assert_equal REF.fetch('errors'), errors
  end

  def test_enforced_claims
    signed = REF.dig('RS256', 'signed')
    [{ subject: 'bad' }, { issuer: 'bad' }, { audience: 'bad' }, { max_age: 0 }].each do |opts|
      assert_raises(JWT::DecodeError) { API.verify(signed, opts, PUBLIC_KEY) }
    end
    assert_raises(JWT::DecodeError) { API.verify(INPUT.fetch(:web), { algorithms: ['HS256'] }, PUBLIC_KEY) }
  end

  def test_key_files
    Dir.mktmpdir do |dir|
      ENV.delete('JWT_PRIVATE_KEY')
      ENV.delete('JWT_PUBLIC_KEY')
      ENV.update('JWT_KEYS_DIR' => dir, 'NODE_ENV' => 'production')
      assert_raises(Molecule::Bond::ConfigurationError) { API::Keys.private_key }
      ENV['NODE_ENV'] = 'development'
      check_persistence(dir)
    end
  end

  private

  def check_persistence(dir)
    first = API::Keys.private_key
    assert_equal first, API::Keys.private_key
    assert_equal OpenSSL::PKey.read(first).public_to_pem, API::Keys.public_key
    assert_equal 0o600, File.stat(File.join(dir, 'development/jwt_private_key.pem')).mode & 0o777
  end

  def check_verified(alg, token, expected)
    _, key = JwtReference.keys(alg)
    result = API.verify(token, VERIFY.merge(algorithms: [alg]), key)
    assert_equal expected, result.transform_keys(&:to_s)
    assert_equal result, API.decode(token, complete: true)
  end

  def invalid_signatures
    tests = [-> { Molecule::Providers::WebCryptoJwt.new(secret: 'bad') },
             -> { Molecule::Providers::WebCryptoJwt.new(secret: SECRET, expires_in_seconds: 0) },
             -> { ADAPTER.sign({}, { algorithm: 'none' }, SECRET) },
             -> { ADAPTER.sign({}, { algorithm: 'HS256', header: { alg: 'RS256' } }, SECRET) }]
    tests.map { |check| assert_raises(ArgumentError, TypeError, &check).message }
  end
end
