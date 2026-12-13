# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'base64'
require 'open3'
require 'stringio'
require_relative '../lib/molecule/providers/encryption/aes'

class EncryptionTest < Minitest::Test
  API = Molecule::Encryption
  KEY = SecureRandom.hex(32)
  NEXT_KEY = SecureRandom.hex(32)
  PREVIOUS = SecureRandom.hex(32)
  CONTEXT = 'tenant/é'
  TEXT = '日本語 and emoji 🌳'
  OPTIONS = { key: KEY, key_version: 3, prior_keys: [{ version: 6, key: PREVIOUS }] }.freeze
  ADAPTERS = { web: Molecule::Providers::WebCrypto, aes: Molecule::Providers::Aes }.freeze
  AES = ADAPTERS.fetch(:aes).new(**OPTIONS)
  SAMPLES = [0, 1, 4095, 4096, 8195].map { |size| SecureRandom.random_bytes(size) }.freeze
  Molecule::Bond.unexpect_bond(:encryption)

  def self.input
    data = ADAPTERS.transform_values { |type| type.new(**OPTIONS).encrypt(TEXT, CONTEXT) }
    streams = SAMPLES.map do |bytes|
      chunks = AES.encrypt_stream(StringIO.new(bytes), context: CONTEXT, chunk_bytes: 4096)
      { source: Base64.strict_encode64(bytes), encrypted: Base64.strict_encode64(chunks.to_a.join) }
    end
    data.merge(key: KEY, next: NEXT_KEY, previous: PREVIOUS, context: CONTEXT, plaintext: TEXT, streams:)
  end

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/encryption.mjs'),
                                  stdin_data: JSON.generate(input))
  raise 'Published encryption adapters unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)

  def teardown
    Molecule::Bond.unbond(:encryption)
  end

  def test_web = exercise(:web)
  def test_aes = exercise(:aes)

  def test_streams
    SAMPLES.zip(REF.fetch(:streams)).each do |original, result|
      check_stream(original, result)
    end
  end

  def check_stream(original, result)
    assert_equal original, Base64.strict_decode64(result.fetch(:plain))
    ciphertext = Base64.strict_decode64(result.fetch(:encrypted))
    assert_equal original, decrypt(ciphertext)
    check_error(result.fetch(:wrong)) { decrypt(ciphertext, 'wrong') }
    check_error(result.fetch(:truncated)) { decrypt(ciphertext[...-16]) }
  end

  def test_header
    check_code('bad-header') { decrypt('short') }
    input = Base64.strict_decode64(REF.fetch(:streams).first.fetch(:encrypted))
    check_code('unknown-key-version') { decrypt(input, CONTEXT, Molecule::Providers::Aes.new(key: KEY)) }
    other = Molecule::Providers::Aes.new(key: NEXT_KEY, key_version: 3)
    check_code('unknown-key') { decrypt(input, CONTEXT, other) }
  end

  def test_corruption
    input = Base64.strict_decode64(REF.fetch(:streams).first.fetch(:encrypted))
    input.setbyte(-1, input.getbyte(-1) ^ 1)
    check_code('auth') { decrypt(input) }
  end

  private

  def decrypt(bytes, context = CONTEXT, adapter = AES)
    adapter.decrypt_stream(StringIO.new(bytes), context:).to_a.join
  end

  def check_error(expected, &)
    error = assert_raises(Molecule::EncryptionStreamError, &)
    assert API.stream_error?(error)
    assert_equal expected, [error.code, error.message]
  end

  def check_code(code, &)
    assert_equal code, assert_raises(Molecule::EncryptionStreamError, &).code
  end

  def exercise(name)
    API.provider = ADAPTERS.fetch(name).new(**OPTIONS)
    result = REF.fetch(name)
    assert_equal result.fetch(:streaming), API.stream?(API.provider)
    assert_equal TEXT, result.fetch(:plain)
    check_context(result.fetch(:encrypted))
    check_hash(result)
    check_rotation(result)
  end

  def check_context(encrypted)
    assert_equal TEXT, API.decrypt(encrypted, CONTEXT)
    assert_raises(OpenSSL::Cipher::CipherError) { API.decrypt(encrypted, 'other') }
  end

  def check_hash(result)
    assert_equal result.fetch(:hash), API.digest(TEXT)
    assert_equal result.fetch(:verified), API.verify(TEXT, result.fetch(:hash))
    refute API.verify('wrong', result.fetch(:hash))
    refute API.verify(TEXT, 'short')
  end

  def check_rotation(result)
    encrypted = result.fetch(:encrypted)
    check_invalid(result, encrypted)
    API.rotate_key(KEY, NEXT_KEY)
    assert_equal TEXT, API.decrypt(result.fetch(:rotated), CONTEXT)
    assert_equal result.fetch(:old), API.decrypt(encrypted, CONTEXT)
    assert_match(/\Av7:/, API.encrypt(''))
  end

  def check_invalid(result, encrypted)
    assert_equal result.fetch(:wrongKey), assert_raises(ArgumentError) { API.rotate_key(PREVIOUS, NEXT_KEY) }.message
    assert_equal result.fetch(:malformed), assert_raises(ArgumentError) { API.decrypt('bad') }.message
    assert_equal result.fetch(:unknown), assert_raises(ArgumentError) {
      API.decrypt(encrypted.sub('v3:', 'v2:'))
    }.message
  end
end
