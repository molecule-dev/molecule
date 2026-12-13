# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'stringio'
require_relative '../lib/molecule/middleware/multipart'

class MultipartTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/multipart.mjs'))
  raise 'Published multipart parser unavailable' unless status.success?

  REF = JSON.parse(output)
  Body = Molecule::Middleware::Body
  Multipart = Body::Multipart

  def setup
    Body.upload_factory = Multipart.method(:new)
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_limits
    REF['sizes'].each { |n, label| assert_equal label, Multipart.format_limit(n) }
    REF['types'].each { |type, value| assert_equal value, Multipart.accepts?([type], ' Image/PNG; charset=binary') }
  end

  def test_multipart
    REF['rows'].each do |row|
      @stored = {}
      assert_equal row['result'], exercise(row), row['mode']
      assert_equal row['stored'], @stored.values, row['mode']
    end
  end

  def upload(name, stream, info)
    id = "item#{@stored.size}"
    @stored[id] = [name, info[:filename], info[:mimeType], stream.read]
    { id: }
  end

  def delete_file(id) = @stored.delete(id)

  private

  def exercise(row)
    env = { 'CONTENT_TYPE' => row['type'], 'rack.input' => StringIO.new(row['raw']) }
    parser = Body.upload(storage: -> { self }, **row['config'].transform_keys(&:to_sym))
    status, _, body = parser.call(env) { respond(env, row) }
    [status, *JSON.parse(body.join).then { |result| result.is_a?(Array) ? result : [result] }]
  ensure
    env['rack.tempfiles']&.each(&:close!)
  end

  def respond(env, row)
    Body.set_uploads(env, 'photo', []) if row['mode'] == 'removed'
    [row['status'], {}, [JSON.generate([env['molecule.body'], Body.uploads(env)])]]
  end
end
