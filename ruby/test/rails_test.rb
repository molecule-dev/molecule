# frozen_string_literal: true

require 'minitest/autorun'
require 'rack/mock'
require 'active_support/testing/time_helpers'
require_relative '../lib/molecule/rails'
require_relative '../lib/molecule/providers/rate_limits'

class ContractApplication < Rails::Application
  config.load_defaults 8.1
  config.api_only = true
  config.eager_load = false
  config.secret_key_base = SecureRandom.hex(64)
  config.hosts << 'example.org'
  config.logger = Logger.new(IO::NULL)
  config.action_dispatch.show_exceptions = :none
  routes.append { mount Molecule::Engine => '/api' }
end

ContractApplication.initialize!

class RailsTest < Minitest::Test
  include ActiveSupport::Testing::TimeHelpers

  def setup
    @request = Rack::MockRequest.new(ContractApplication)
    database = Molecule::Database.new(adapter: 'sqlite3', database: ':memory:')
    database.prepare
    Molecule::Bond.bond(:database, database)
    Molecule::Bond.bond(:jwt, Molecule::Tokens.new(secret: SecureRandom.hex(32)))
    Molecule::Bond.bond(:password, Molecule::Passwords.new)
    Molecule::Bond.bond('rate-limit', Molecule::Providers::MemoryRateLimit.new)
  end

  def teardown
    Molecule::Bond.reset
  end

  def send_json(method, path, body = {}, headers = {})
    @request.request(method, "/api#{path}", { 'HTTP_HOST' => 'example.org', 'CONTENT_TYPE' => 'application/json',
                                              'HTTP_COOKIE' => @cookie.to_s,
                                              input: JSON.generate(body) }.merge(headers))
  end

  def signup
    result = send_json('POST', '/users', email: 'user@example.test', password: 'passphrase', planKey: 'paid')
    assert_equal 201, result.status
    capture_cookie(result)
    user = JSON.parse(result.body).fetch('user')
    refute user.key?('planKey')
    refute user.key?('password_digest')
    user.fetch('id')
  end

  def capture_cookie(result)
    @cookie = Array(result['set-cookie']).find { |item| item.start_with?('token=') }
    assert_match(/httponly/i, @cookie)
    @cookie = @cookie.split(';').first
  end

  def test_bcrypt_utf8_limit
    result = send_json('POST', '/users', email: 'user@example.test', password: 'é' * 37)
    assert_equal 400, result.status
    assert_equal 'user.error.passwordTooLong', JSON.parse(result.body).fetch('errorKey')
    assert_nil result['set-cookie']
    signup
  end

  def test_renew_cookie
    signup
    original = cookie_claims
    refute_equal original.fetch('deviceId'), original.fetch('id')
    travel_to(Time.now + 2.hours) do
      result = send_json('GET', '/users/me')
      check_renewal(result)
      capture_cookie(result)
      renewed = cookie_claims
      compare_claims(original, renewed)
    end
  end

  def cookie_claims
    Molecule::Bond.require(:jwt).verify(@cookie.delete_prefix('token='))
  end

  def check_renewal(result)
    assert_equal 200, result.status
    assert_nil result['authorization']
    refute JSON.parse(result.body).key?('accessToken')
    assert_includes result['set-cookie'].join(';'), "sessionId=#{cookie_claims.fetch('id')}"
  end

  def compare_claims(original, renewed)
    assert_operator renewed.fetch('iat'), :>, original.fetch('iat')
    assert_equal original.except('exp', 'iat'), renewed.except('exp', 'iat')
    assert_equal original.fetch('exp') - original.fetch('iat'), renewed.fetch('exp') - renewed.fetch('iat')
  end

  def test_cookie_and_logout
    signup
    result = send_json('GET', '/users/me')
    assert_equal 200, result.status
    refute JSON.parse(result.body).key?('accessToken')
    assert_nil result['authorization']
    assert_equal 200, send_json('POST', '/users/logout').status
    assert_equal 401, send_json('GET', '/users/me').status
  end

  def test_account
    path = "/users/#{signup}"
    assert_equal 403, send_json('PATCH', path, {}, 'HTTP_ORIGIN' => 'https://other.invalid').status
    assert_equal 200, send_json('PATCH', path, name: 'Updated').status
    assert_equal 'Updated', JSON.parse(send_json('GET', path).body).dig('user', 'name')
  end

  def test_password
    path = "/users/#{signup}"
    change = { currentPassword: 'passphrase', newPassword: 'new passphrase' }
    assert_equal 200, send_json('PATCH', "#{path}/password", change).status
    assert_equal 403, send_json('PATCH', "#{path}/password", change).status
  end

  def create_comment
    signup
    result = send_json('POST', '/project/example/comments', body: 'Hello')
    assert_equal 201, result.status
    assert_equal '99', result['ratelimit-remaining']
    "/comments/#{JSON.parse(result.body).fetch('id')}"
  end

  def test_comments
    path = create_comment
    assert_equal 200, send_json('PUT', path, body: 'Updated').status
    assert_equal 'Updated', JSON.parse(send_json('GET', path).body).fetch('body')
    assert_equal 204, send_json('DELETE', path).status
    assert_equal 404, send_json('GET', path).status
  end
end

class RailsCorsTest < Minitest::Test
  def preflight(origin)
    Rack::MockRequest.new(ContractApplication).options('/api/users', 'HTTP_HOST' => 'example.org',
                                                                     'HTTP_ORIGIN' => origin)
  end

  def test_preflight
    response = preflight('capacitor://localhost')
    assert_equal 204, response.status
    assert_equal 'capacitor://localhost', response['access-control-allow-origin']
    assert_nil response['content-length']
    denied = preflight('https://other.invalid')
    assert_nil denied['access-control-allow-origin']
  end
end
