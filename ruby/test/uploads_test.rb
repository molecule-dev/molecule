# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'tmpdir'
require 'stringio'
require_relative '../lib/molecule/providers/uploads/filesystem'
require_relative '../lib/molecule/middleware/multipart'

# Wire format of a multipart form with one file.
module UploadRequestFixture
  def multipart
    input = "--part\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"a.png\"\r\n" \
            "Content-Type: image/png\r\n\r\nhello\r\n--part--\r\n"
    { 'CONTENT_TYPE' => 'multipart/form-data; boundary=part', 'rack.input' => StringIO.new(input) }
  end
end

class UploadsTest < Minitest::Test
  include UploadRequestFixture

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/uploads.mjs'))
  raise 'Published uploads unavailable' unless status.success?

  REF = JSON.parse(output)
  API = Molecule::Uploads
  Body = API::Body
  INFO = REF['info'].transform_keys(&:to_sym).freeze
  Molecule::Bond.unexpect_bond(:uploads)

  def setup
    @root = Dir.mktmpdir
    @path = File.join(@root, 'storage')
    @storage = Molecule::Providers::FilesystemUploads.new(@path)
  end

  def teardown
    Molecule::Bond.reset
    FileUtils.remove_entry_secure(@root)
  end

  def test_registry
    errors = [assert_raises(Molecule::Bond::ConfigurationError) { API.provider }.message]
    errors << assert_raises(ArgumentError) { API.receive(field: 'x', types: ['text/html']) }.message
    assert_equal REF['errors'], errors
    API.provider = @storage
    assert_equal REF['has'], API.provider?
    assert_same @storage, API.provider
  end

  def test_types
    REF.fetch('rows').each do |row|
      type = row['type']
      assert_equal row['blocked'], API.blocked?(type)
      assert_nil API.check!(mimeType: type, allowActiveTypes: true)
      compare_refusal(row['refusal'], type)
    end
  end

  def compare_refusal(expected, type)
    return assert_nil API.check!(mimeType: type) unless expected

    refusal = assert_raises(Body::Refusal) { API.check!(mimeType: type) }
    assert_equal expected, [refusal.status, refusal.key, refusal.message]
  end

  def test_downloads
    REF.fetch('rows').each do |row|
      stream = StringIO.new('data')
      status, headers, body = API.send_upload(stream, inline: true, filename: "fóo%\"\\\r\n.png", type: row['type'],
                                                      size: 4)
      assert_equal 200, status
      assert_equal row['headers'], headers
      assert_equal ['data'], body.enum_for(:each).to_a
      body.close
      assert_predicate stream, :closed?
    end
  end

  def test_filesystem
    @storage.ping
    file = @storage.upload('photo', StringIO.new('hello'), INFO)
    id = file.fetch(:id)
    assert_equal REF['metadata'], file.except(:id).transform_keys(&:to_s)
    assert_equal REF['text'], read_file(id)
    assert_nil @storage.get_file('../invalid')
    @storage.delete_file(id)
    assert_nil @storage.get_file(id)
  end

  def test_links
    target = File.join(@path, '.gitignore')
    id = SecureRandom.uuid
    File.symlink(target, File.join(@path, id))
    assert_nil @storage.get_file(id)
    assert_raises(Errno::ENOENT) { @storage.file_stream(id) }
    @storage.delete_file(id)
    assert File.symlink?(File.join(@path, id))
    assert_equal "*\n", File.read(target)
  end

  def test_interrupted
    stream = Object.new
    stream.define_singleton_method(:read) { |*| raise IOError }
    assert_raises(IOError) { @storage.upload('photo', stream, INFO) }
    assert_equal ['.gitignore'], Dir.children(@path)
  end

  def test_receive
    API.provider = @storage
    Body.upload_factory = Body::Multipart.method(:new)
    handler = API.receive(field: 'photo')
    env = multipart
    handler.call(env) { [201, {}, []] }
    assert_equal 'hello', read_file(API.files(env).first[:id])
    verify_discard(env)
  ensure
    env['rack.tempfiles']&.each(&:close!)
  end

  private

  def verify_discard(env)
    API.discard(env)
    assert_empty API.files(env)
    assert_equal ['.gitignore'], Dir.children(@path)
  end

  def read_file(id)
    stream = @storage.get_file(id)
    stream.read
  ensure
    stream&.close
  end
end
