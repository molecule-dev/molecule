# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/middleware/cors'

class CorsTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/cors.mjs'))
  raise 'Published CORS unavailable' unless status.success?

  REF = JSON.parse(output)
  Cors = Molecule::Middleware::Cors

  def teardown
    Molecule::Bond.reset
  end

  def test_missing
    refute Cors.provider?
    errors = %i[provider create].map do |method|
      assert_raises(Molecule::Bond::ConfigurationError) { Cors.public_send(method) }.message
    end
    assert_equal REF['errors'], errors
  end

  def test_express = check_profile(:express)
  def test_hono = check_profile(:hono)

  def test_vary
    policy = Cors::Policy.new(origin: ->(origin) { origin == 'https://app.test' })
    app = -> { [200, { 'vary' => 'Accept-Encoding' }, []] }
    assert_equal 'Accept-Encoding, Origin', policy.call({ 'HTTP_ORIGIN' => 'https://app.test' }, &app)[1]['vary']
    assert_equal app.call, policy.call({ 'HTTP_ORIGIN' => 'null' }, &app)
  end

  private

  def options(mode)
    case mode
    when 'custom'
      { origin: ['https://app.test'], allowedHeaders: %w[X-Test Content-Type], methods: %w[HEAD PUT],
        exposedHeaders: %w[Authorization Content-Disposition], maxAge: 300, optionsSuccessStatus: 200 }
    when 'wildcard' then { origin: '*', credentials: true }
    when 'disabled' then { origin: false }
    else Cors.defaults(REF['env'].merge('NODE_ENV' => mode))
    end
  end

  def check_profile(profile)
    Cors.factory = ->(**opts) { Cors::Policy.new(profile:, **opts) }
    REF.fetch(profile.to_s).each do |row|
      config = options(row['mode'])
      if row['error']
        check_error(row, config)
      else
        Cors.provider = Cors.create(**config)
        compare(row)
      end
    end
  end

  def check_error(row, config)
    assert_equal row['error'], assert_raises(ArgumentError) { Cors.create(**config) }.message
  end

  def compare(row)
    env = { 'HTTP_ORIGIN' => row['origin'], 'REQUEST_METHOD' => row['method'],
            'HTTP_ACCESS_CONTROL_REQUEST_HEADERS' => 'Content-Type, X-Test' }
    response = Cors.call(env) { [201, {}, []] }
    assert_equal [row['status'], row['headers'], []], response, row.inspect
  end
end
