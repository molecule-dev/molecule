# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/middleware/cookie_header'
require_relative '../lib/molecule/middleware/telemetry'
require_relative '../lib/molecule/validation'

class HttpMiddlewareTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/middleware.mjs'))
  raise 'Published middleware unavailable' unless status.success?

  REF = JSON.parse(output)
  Cookies = Molecule::Middleware::Cookies
  Validation = Molecule::Validation

  def teardown
    Molecule::Bond.reset
  end

  def test_missing
    errors = %i[parser create].map do |method|
      assert_raises(Molecule::Bond::ConfigurationError) { Cookies.public_send(method) }.message
    end
    assert_equal REF['missing'], errors
  end

  def test_signed_header
    header = Cookies::Header.new(Cookies::Parser.new('former'), now: -> { Time.at(1_700_000_000) })
    value = header.serialize('session', 'j:{"x":"a+b"}', signed: true, secure: true, httpOnly: true,
                                                         sameSite: 'lax', maxAge: 2550)
    assert_equal REF['serialized'], value
    assert_raises(ArgumentError) { header.serialize('x', 'abc', path: "/\r\nX: bad") }
    assert_raises(ArgumentError) { header.serialize('x;y', 'abc') }
  end

  def test_express = check_cookies(:express)
  def test_hono = check_cookies(:hono)

  def test_telemetry
    previous = Molecule::Logger.level
    Molecule::Logger.level = :info
    events = capture_events
    [200, 401, 500, 204].each { |status| request(status) }
    assert_equal REF['events'], JSON.parse(JSON.generate(events))
  ensure
    Molecule::Logger.level = previous
  end

  def test_validation
    REF.fetch('validation').each do |input, email, strict, published, current|
      if input == 'c65f9c8d-81f9-7376-93ea-3574d5adbf21'
        assert_equal [false, true], [published, current] # npm 1.0.4 predates RFC 9562
      else
        assert_equal published, current
      end
      actual = [Validation.email?(input), Validation.email?(input, strict: true), Validation.uuid?(input)]
      assert_equal [email, strict, current], actual, input
    end
  end

  def test_schema
    valid = { name: 'Ruby', tags: ['api'] }
    invalid = { name: 'a', tags: ['x'] }
    error = assert_raises(ArgumentError) { validate_props(invalid) }
    results = [validate_props(valid), Validation.validate(Schema, valid), Validation.safe_parse(Schema, valid),
               Validation.safe_parse(Schema, invalid)[:success], error.message]
    assert_equal REF['props'], JSON.parse(JSON.generate(results))
  end

  # Native schema with the same two minimum length constraints as the Zod reference.
  module Schema
    def self.safe_parse(data)
      issues = []
      issues << { path: [:name], message: 'too short' } if data[:name].size < 2
      data[:tags].each_with_index do |tag, i|
        issues << { path: [:tags, i], message: 'invalid' } if tag.size < 2
      end
      return { success: true, data: } if issues.empty?

      { success: false, error: { issues: } }
    end

    def self.parse(data) = safe_parse(data).fetch(:data)
  end

  private

  def validate_props(props)
    Validation.get_valid_props(name: 'user', schema: Schema, props:)
  end

  def capture_events
    events = []
    provider = Object.new
    %i[info warn error].each do |method|
      provider.define_singleton_method(method) { |*args| events << [method, *args] }
    end
    provider.define_singleton_method(:track) { |**event| events << event }
    Molecule::Bond.bond(:analytics, provider)
    Molecule::Logger.logger = provider
    events
  end

  def resolve(env, code)
    raise 'test' if code == 500

    { id: env['id'] }
  end

  def request(status)
    now = 0
    clock = -> { now }
    app = Molecule::Middleware::RequestLogging.new(->(_) { [status, {}, []] }, clock:, base_fields: { app: 'ruby' },
                                                                               resolve_fields: method(:resolve))
    track = Molecule::Middleware::Analytics.new(app, clock:)
    body = track.call('REQUEST_METHOD' => 'POST', 'PATH_INFO' => status == 204 ? '/health' : '/route',
                      'QUERY_STRING' => 'private=1', 'id' => 42).last
    now += 15
    body.close if body.respond_to?(:close)
  end

  def check_cookies(profile)
    Cookies.factory = ->(secret) { Cookies::Parser.new(secret, profile:) }
    expected = REF['parsed'][profile.to_s]
    check_errors(expected)
    assert_equal(expected['results'], [nil, %w[current former], 'other'].map { |key| parse(key) })
  end

  def check_errors(expected)
    errors = [[], [''], ['a', '']].map { |key| assert_raises(ArgumentError) { Cookies.create(key) }.message }
    assert_equal expected['errors'], errors
  end

  def parse(key)
    Cookies.parser = Cookies.create(key)
    env = { 'HTTP_COOKIE' => REF.fetch('header') }
    calls = 0
    2.times { Cookies.call(env) { calls += 1 } }
    [env['molecule.cookies'], env['molecule.signed_cookies'], calls, Cookies.parser?]
  end
end
