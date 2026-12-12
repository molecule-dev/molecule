# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'stringio'
require_relative '../lib/molecule/middleware/body'

class BodyTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/body.mjs'))
  raise 'Published body parsers unavailable' unless status.success?

  REF = JSON.parse(output)
  Body = Molecule::Middleware::Body

  def teardown
    Molecule::Bond.reset
  end

  def test_missing
    errors = %i[parser json].map do |method|
      assert_raises(Molecule::Bond::ConfigurationError) { Body.public_send(method) }.message
    end
    upload = Body.upload(field: 'files')
    errors << assert_raises(Molecule::Bond::ConfigurationError) { upload.call({}) }.message
    assert_equal REF['errors'], errors
  end

  def test_upload_factory
    env = {}
    handler = Body.upload(field: 'files')
    install_factory
    2.times { handler.call(env) { assert_equal 1, Body.uploads(env).length } }
    Body.set_uploads(env, 'other', [{ 'id' => 'two' }])
    assert_equal REF['files'], [@factories, Body.uploads(env, 'files'), Body.uploads(env), Body.uploads(env, 'missing')]
  end

  def install_factory
    @factories = 0
    Body.upload_factory = lambda do |field:|
      @factories += 1
      lambda { |req, &block|
        Body.set_uploads(req, field, [{ 'id' => 'one' }])
        block.call
      }
    end
  end

  def test_express = check_profile('express')
  def test_hono = check_profile('hono')

  def test_bounded
    stream = StringIO.new('x' * 100_000)
    parser = Body::Parser.new(limit: '1kb')
    env = { 'rack.input' => stream, 'CONTENT_TYPE' => 'application/json' }
    failure = assert_raises(Body::InvalidJson) { parser.call(env) { flunk } }
    assert_equal 413, failure.status
    assert_equal 1025, stream.pos
    assert_nil failure.cause
    assert_raises(ArgumentError) { Body::Parser.new(limit: '0mb') }
  end

  private

  def check_profile(profile)
    Body.json_factory = ->(**opts) { Body::Parser.new(profile: profile.to_sym, global: false, **opts) }
    REF['rows'].each do |row|
      next unless row['profile'] == profile

      Body.parser = parser_for(row)
      assert Body.parser?
      assert_equal row['outcome'], outcome(row), row['type']
    end
  end

  def parser_for(row)
    return Body.json(**row['options'].transform_keys(&:to_sym)) if row['options']

    Body::Parser.new(profile: row['profile'].to_sym)
  end

  def outcome(row)
    stream = StringIO.new(row['raw'])
    env = { 'CONTENT_TYPE' => row['type'], 'rack.input' => stream }
    response = Body.call(env) { return [200, env['molecule.body'], env['molecule.raw_body']] }
    [response[0], JSON.parse(response[2][0])]
  rescue Body::InvalidJson => e
    [e.status, e.key || e.message]
  ensure
    check_position(stream, row)
  end

  def check_position(stream, row)
    assert_equal 0, stream.pos if row['type'].start_with?('multipart/')
  end
end
