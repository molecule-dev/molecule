# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require 'securerandom'
require_relative '../lib/molecule/providers/jwt/json_web_token'

class JwtOptionsTest < Minitest::Test
  SECRET = SecureRandom.hex(48)
  ADAPTER = Molecule::Providers::JsonWebToken.new
  FIELDS = { 'expiresIn' => :expires_in, 'notBefore' => :not_before, 'maxAge' => :max_age }.freeze

  def outcome(action, claims, options, missing)
    key = missing ? '' : SECRET
    params = options.transform_keys { |name| FIELDS.fetch(name, name.to_sym) }
    if action == 'sign'
      token = ADAPTER.sign(claims, params, key)
      result = ADAPTER.decode(token, complete: true)
      return result.slice(:header, :payload).transform_keys(&:to_s)
    end
    ADAPTER.verify(ADAPTER.sign(claims, {}, SECRET), params, key)
  rescue JWT::DecodeError, ArgumentError, TypeError => e
    { 'error' => e.message }
  end

  def test_options
    raw, status = Open3.capture2('node', File.join(__dir__, 'reference/jwt-options.mjs'))
    assert status.success?
    JSON.parse(raw).each { |row| verify_row(row) }
  end

  private

  def verify_row(row)
    actual = outcome(*row.values_at('action', 'claims', 'options', 'missing'))
    expected = normalize_expected(row, actual)
    assert_equal expected, actual, row.fetch('options').inspect
  end

  def normalize_expected(row, actual)
    expected = row.fetch('outcome')
    return expected unless row.fetch('action') == 'sign' && row.fetch('claims') == { 'iat' => 0 }

    actual_iat = actual.dig('payload', 'iat')
    assert_in_delta expected.dig('payload', 'iat'), actual_iat, 5
    expected.merge('payload' => expected.fetch('payload').merge('iat' => actual_iat))
  end
end
