# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule'
require_relative '../lib/molecule/password'

class PasswordsTest < Minitest::Test
  VALUE = "café-#{SecureRandom.hex(8)}".freeze
  ADAPTERS = { bcrypt: Molecule::Passwords.new, scrypt: Molecule::Scrypt.new }.freeze
  DIGESTS = ADAPTERS.transform_values do |adapter|
    Molecule::Password.tap do |api|
      api.provider = adapter
    end.hash_password(VALUE, 4)
  end.freeze
  Molecule::Bond.unexpect_bond(:password)
  Molecule::Bond.unbond(:password)
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/passwords.mjs'),
                                  stdin_data: JSON.generate(password: VALUE, digests: DIGESTS))
  raise 'Failed npm password comparison' unless status.success?

  REFERENCE = JSON.parse(output, symbolize_names: true)

  def teardown
    Molecule::Bond.unexpect_bond(:password)
    Molecule::Bond.unbond(:password)
  end

  def test_facade
    refute Molecule::Password.provider?
    assert_raises(Molecule::Bond::ConfigurationError) { Molecule::Password.provider }
    ADAPTERS.each do |name, provider|
      Molecule::Password.provider = provider
      check_comparisons(REFERENCE.fetch(name))
    end
  end

  def check_comparisons(reference)
    assert Molecule::Password.compare(VALUE, reference.fetch(:digest))
    refute Molecule::Password.compare('wrong', reference.fetch(:digest))
    assert reference.fetch(:accepted)
    refute reference.fetch(:rejected)
  end

  def test_bcrypt
    adapter = ADAPTERS.fetch(:bcrypt)
    error = assert_raises(RangeError) { adapter.hash_password('é' * 37, 4) }
    assert_equal REFERENCE.fetch(:limit), error.message
    [3, 17, 4.5].each { |rounds| assert_raises(RangeError) { adapter.hash_password(VALUE, rounds) } }
  end

  def test_bcrypt_comparison
    adapter = ADAPTERS.fetch(:bcrypt)
    refute adapter.compare('wrong', 'malformed')
    assert adapter.compare('é' * 36, adapter.hash_password('é' * 36, 4))
  end

  def test_scrypt
    assert REFERENCE.fetch(:legacy)
    assert ADAPTERS.fetch(:scrypt).compare(VALUE, REFERENCE.dig(:bcrypt, :digest))
    refute ADAPTERS.fetch(:scrypt).compare(VALUE, DIGESTS.fetch(:scrypt).sub('32768', '65536'))
  end
end
