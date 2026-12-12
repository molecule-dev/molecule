# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'stringio'
require_relative '../lib/molecule/providers'

class UploadFactoriesTest < Minitest::Test
  def setup
    @before = ENV.to_h
    @root = Dir.mktmpdir
    ENV['FILE_UPLOAD_PATH'] = File.join(@root, 'one')
    ENV['FILE_UPLOAD_MIRROR_PATH'] = File.join(@root, 'two')
    ENV['ENCRYPTION_KEY'] = SecureRandom.hex(32)
    Molecule::Providers.install(['@molecule/api-encryption-aes'])
  end

  def teardown
    ENV.replace(@before)
    FileUtils.remove_entry_secure(@root)
    Molecule::Bond.reset
    %i[uploads encryption].each { |name| Molecule::Bond.unexpect_bond(name) }
  end

  def test_selection
    %w[filesystem mirror encrypted].each do |name|
      Molecule::Providers.install(["@molecule/api-uploads-#{name}"])
      assert Molecule::Middleware::Body.upload_factory
      round_trip(Molecule::Bond.require(:uploads))
    end
    Molecule::Providers.install(['@molecule/api-uploads-s3'])
    assert_instance_of Molecule::Providers::S3Uploads, Molecule::Bond.require(:uploads)
  end

  def round_trip(store)
    file = store.upload('file', StringIO.new('hello'), { mimeType: 'text/plain', encoding: '7bit' })
    stream = store.get_file(file[:id])
    assert_equal 'hello', stream.read
    store.delete_file(file[:id])
    assert_nil store.get_file(file[:id])
  ensure
    stream&.close
  end
end
