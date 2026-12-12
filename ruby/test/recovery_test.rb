# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'
require_relative '../lib/molecule/providers/capture'

class RailsTest
  def test_recovery
    previous = ENV.to_h
    expected = recovery_fixture
    ENV.delete('EMAIL_FROM')
    ENV.update(expected.fetch('env'))
    signup
    compare_recovery(expected)
    assert_equal 401, send_json('GET', '/users/me').status
    login_after_recovery
  ensure
    ENV.replace(previous)
  end

  def recovery_fixture
    json, _, status = Open3.capture3('node', File.join(__dir__, 'reference/recovery.mjs'))
    assert status.success?
    JSON.parse(json)
  end

  def compare_recovery(expected)
    provider = Molecule::Providers::Capture.new
    expected.fetch('trace').each_with_index do |(action, body, outcome), index|
      prepare_step(provider, index, expected.fetch('mail'))
      body['token'] = @reset if body['token'] == '<TOKEN>'
      response = send_json('POST', "/users/#{action}-password", body)
      assert_equal outcome, { 'statusCode' => response.status, 'body' => JSON.parse(response.body) }
    end
  end

  def prepare_step(provider, index, message)
    Molecule::Bond.bond(:email, provider) if index == 2
    assert provider.messages.empty? if index == 3
    @reset = compare_message(provider, message) if index == 4
  end

  def compare_message(provider, expected)
    message = provider.messages.pop(true).except(:id)
    token = message.fetch(:text)[/[0-9a-f]{64}/]
    refute_nil token
    assert_equal expected, JSON.parse(JSON.generate(message).gsub(token, '<TOKEN>'))
    assert_equal Digest::SHA256.hexdigest(token), Molecule::Database::User.first.reset_digest
    token
  end

  def login_after_recovery
    credentials = { email: 'user@example.test', password: 'passphrase' }
    assert_equal 403, send_json('POST', '/users/log-in', credentials).status
    assert_equal 200, send_json('POST', '/users/log-in', credentials.merge(password: 'replacement')).status
  end

  def test_expired_recovery
    signup
    provider = Molecule::Providers::Capture.new
    Molecule::Bond.bond(:email, provider)
    first, second = Array.new(2) { new_token(provider) }
    reject_token(first)
    reject_outside_window(second)
    assert_equal 200, send_json('GET', '/users/me').status
  end

  def reject_outside_window(second)
    travel_to(2.hours.from_now) { reject_token(second) }
    travel_to(2.hours.ago) { reject_token(second) }
  end

  def new_token(provider)
    assert_equal 200, send_json('POST', '/users/forgot-password', email: 'user@example.test').status
    provider.messages.pop(true).fetch(:text)[/[0-9a-f]{64}/]
  end

  def reject_token(token)
    result = send_json('POST', '/users/reset-password', token: token, password: 'replacement')
    assert_equal 401, result.status
    assert_equal 'user.error.invalidToken', JSON.parse(result.body).fetch('errorKey')
  end
end
