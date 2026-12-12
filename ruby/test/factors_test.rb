# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'
require_relative '../lib/molecule/providers/capture'
require_relative '../lib/molecule/providers/totp'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/factors.mjs'))
  raise 'Published user factor contract unavailable' unless status.success?

  FACTORS = JSON.parse(output)

  def setup_factor
    Molecule::Bond.bond('two-factor', Molecule::Providers::Totp.new)
    @factor_path = "/users/#{signup}/verify-two-factor"
  end

  def factor(action, token = nil)
    send_json('POST', @factor_path, action: action, token: token)
  end

  def factor_response(result)
    { 'statusCode' => result.status, 'body' => JSON.parse(result.body) }
  end

  def test_factor_errors
    setup_factor
    responses = [factor('enable'), factor('enable', '123456'), factor('disable', '123456'), factor('invalid')]
    assert_equal(FACTORS.fetch('errors'), responses.map { |response| factor_response(response) })
    assert_equal '0', factor('enable')['ratelimit-remaining']
    assert_equal 429, factor('enable').status
  end

  def test_factor_login
    setup_factor
    challenge(enable_factor)
    finish_login
    assert_equal 200, sign_in_factor(nil).status
  end

  def enable_factor
    secret = JSON.parse(factor('setup').body).fetch('secret')
    refute_includes Molecule::Database::User.first.pending_factor, secret
    @otp = ROTP::TOTP.new(secret)
    token = @otp.now
    assert_equal FACTORS.fetch('enabled'), factor_response(factor('enable', token))
    token
  end

  def finish_login
    travel_to(1.minute.from_now) { assert_equal 200, sign_in_factor(@otp.now).status }
    travel_to(2.minutes.from_now) do
      assert_equal FACTORS.fetch('disabled'), factor_response(factor('disable', @otp.now))
    end
  end

  def challenge(token)
    devices = Molecule::Database::Device.count
    { 'missing' => nil, 'replay' => token, 'malformed' => 123 }.each do |key, value|
      result = sign_in_factor(value)
      assert_equal FACTORS.fetch(key), factor_response(result)
      assert_nil result['set-cookie']
      assert_nil result['authorization']
    end
    assert_equal devices, Molecule::Database::Device.count
  end

  def sign_in_factor(value)
    send_json('POST', '/users/log-in', email: 'user@example.test', password: 'passphrase', twoFactorToken: value)
  end

  def test_factor_unavailable
    setup_factor
    Molecule::Database::User.first.update!(two_factor_enabled: true)
    assert_equal 500, sign_in_factor(nil).status
    assert_equal 1, Molecule::Database::Device.count
  end

  def test_nested_credentials
    body = { credentials: { email: 'user@example.test', password: 'sample' } }
    assert_equal FACTORS.fetch('nested'), factor_response(send_json('POST', '/users/log-in', body))
  end

  def test_reset_challenge
    setup_factor
    enable_factor
    credentials = reset_credentials
    assert_equal 206, send_json('POST', '/users/log-in', credentials).status
    finish_reset(credentials)
  end

  def finish_reset(credentials)
    travel_to(1.minute.from_now) do
      body = credentials.merge(twoFactorToken: @otp.now)
      assert_equal 200, send_json('POST', '/users/log-in', body).status
      assert_equal 403, send_json('POST', '/users/log-in', body).status
    end
  end

  def reset_credentials
    provider = Molecule::Providers::Capture.new
    Molecule::Bond.bond(:email, provider)
    address = 'user@example.test'
    assert_equal 200, send_json('POST', '/users/forgot-password', email: address).status
    token = provider.messages.pop(true).fetch(:text)[/[0-9a-f]{64}/]
    { email: address, passwordResetToken: token }
  end

  def test_account_quota
    travel_to(Time.at(FACTORS.fetch('epoch'))) do
      FACTORS.fetch('quotas').each do |expected|
        result = send_json('POST', '/users/forgot-password', email: 'other@example.test')
        expected.fetch('headers').each { |name, value| assert_equal value, result[name] }
        assert_equal expected.except('headers'), factor_response(result) if expected.key?('body')
      end
    end
  end
end
