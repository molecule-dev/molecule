# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'open3'
require 'stringio'
require_relative '../lib/molecule/providers/uploads/encrypted'
require_relative '../lib/molecule/providers/uploads/filesystem'
require_relative '../lib/molecule/providers/encryption/aes'

class EncryptedUploadsTest < Minitest::Test
  API = Molecule::Providers::EncryptedUploads
  INFO = { filename: 'a.png', encoding: '7bit', mimeType: 'image/png' }.freeze
  CONTEXT = 'tenant/東京'
  Molecule::Bond.unexpect_bond(:uploads)
  Molecule::Bond.unexpect_bond(:encryption)

  def setup
    @path = Dir.mktmpdir
    @inner = Molecule::Providers::FilesystemUploads.new(@path)
    @key = SecureRandom.hex(32)
    @aes = Molecule::Providers::Aes.new(key: @key)
    @store = API.new(inner: @inner, encryption: @aes, chunk_bytes: 4096, context: ->(**) { CONTEXT })
    @plain = SecureRandom.random_bytes(14_456)
  end

  def teardown
    FileUtils.remove_entry_secure(@path)
  end

  def test_interop
    file = @store.upload('photo', StringIO.new(@plain), INFO)
    ref = reference(file[:id])
    compare_sizes(file, ref)
    compare_stream(ref)
    compare_ids(ref)
    @store.delete_file(file[:id])
    assert_nil @store.get_file(file[:id])
  end

  def compare_sizes(file, ref)
    assert_equal @plain, Base64.strict_decode64(ref[:text])
    assert_equal file[:size], ref[:size]
    assert_operator file[:size], :>, @plain.bytesize
  end

  def test_unavailable
    store = API.new(inner: @inner, encryption: Object.new)
    assert_raises(API::Unavailable) { store.upload('file', StringIO.new(@plain), INFO) }
    assert_empty Dir.children(@path)
  end

  def test_tampering
    file = @store.upload('photo', StringIO.new(@plain), INFO)
    inner_id = @store.parse_id(file[:id])[:innerId]
    stream = @store.get_file(@store.encode_id('wrong', inner_id))
    assert_raises(Molecule::EncryptionStreamError) { stream.read }
    @store.abort_upload(file)
    assert_nil @store.get_file(file[:id])
  ensure
    stream&.close
  end

  private

  def compare_stream(ref)
    error = assert_raises(API::ContextMismatch) { @store.get_file(ref[:id], expect_context: 'wrong') }
    assert_equal ref[:mismatch], error.message
    stream = @store.get_file(ref[:id], expect_context: CONTEXT)
    assert_equal @plain, stream.read(1024) + stream.read
    assert_nil stream.read(1)
  ensure
    stream&.close
  end

  def compare_ids(ref)
    ref.fetch(:parsed).each do |id, parsed|
      if parsed
        assert_equal parsed, @store.parse_id(id)
        assert_equal id, @store.encode_id(parsed[:context], parsed[:innerId])
      else
        refute @store.encrypted_id?(id)
      end
    end
  end

  def reference(id)
    input = { path: @path, key: @key, id:, plain: Base64.strict_encode64(@plain), info: INFO, context: CONTEXT }
    script = File.join(__dir__, 'reference/encrypted_uploads.mjs')
    output, status = Open3.capture2('node', script, stdin_data: JSON.generate(input))
    assert status.success?
    JSON.parse(output, symbolize_names: true)
  end
end
