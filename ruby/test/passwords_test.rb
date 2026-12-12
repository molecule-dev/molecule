# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'minitest/mock'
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
    assert_equal REFERENCE.fetch(:limit), [error.message, error.status_code, error.error_key]
    [3, 17, 4.5].each { |rounds| assert_raises(RangeError) { adapter.hash_password(VALUE, rounds) } }
  end

  def test_invalid_inputs
    adapter = ADAPTERS.fetch(:bcrypt)
    REFERENCE.fetch(:invalid).each do |value, hash_error, compare_error|
      assert_equal hash_error, assert_raises(TypeError) { adapter.hash_password(value, 4) }.message
      assert_equal compare_error, assert_raises(TypeError) { adapter.compare(VALUE, value) }.message
      refute adapter.compare(value, DIGESTS.fetch(:bcrypt))
    end
  end

  def test_bcrypt_comparison
    adapter = ADAPTERS.fetch(:bcrypt)
    refute adapter.compare('wrong', 'malformed')
    assert adapter.compare('é' * 36, adapter.hash_password('é' * 36, 4))
  end

  def test_failure_privacy
    events = capture_failures
    BCrypt::Password.stub(:create, ->(*) { raise VALUE }) do
      problem = assert_raises(RuntimeError) { ADAPTERS.fetch(:bcrypt).hash_password(VALUE, 4) }
      assert_equal VALUE, problem.message
    end
    assert_equal 'bcrypt hashing failed.', events.first.dig(:properties, :message)
    refute_includes JSON.generate(events), VALUE
  ensure
    Molecule::Bond.unbond(:analytics)
    Molecule::Analytics.reset_failure_throttle
  end

  def capture_failures
    events = []
    reporter = Object.new
    reporter.define_singleton_method(:track) { |**event| events << event }
    Molecule::Analytics.provider = reporter
    events
  end

  def test_scrypt
    assert REFERENCE.fetch(:legacy)
    assert ADAPTERS.fetch(:scrypt).compare(VALUE, REFERENCE.dig(:bcrypt, :digest))
    refute ADAPTERS.fetch(:scrypt).compare(VALUE, DIGESTS.fetch(:scrypt).sub('32768', '65536'))
  end
end
