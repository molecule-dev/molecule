# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'stringio'
require_relative '../../lib/molecule/providers/uploads/s3'

class S3UploadsTest < Minitest::Test
  API = Molecule::Providers::S3Uploads
  INFO = { filename: 'hello.txt', encoding: '7bit', mimeType: 'text/plain' }.freeze
  PREFIX = 'private/'
  Molecule::Bond.unexpect_bond(:uploads)

  def setup
    @bucket = "ruby#{SecureRandom.hex(8)}"
    @store = API.new(bucket: @bucket, key_prefix: PREFIX, force_path_style: true,
                     endpoint: ENV.fetch('DEPLOY_TARGET_S3_ENDPOINT'),
                     access_key_id: ENV.fetch('DEPLOY_TARGET_S3_ACCESS_KEY_ID'),
                     secret_access_key: ENV.fetch('DEPLOY_TARGET_S3_SECRET_ACCESS_KEY'))
    @client = @store.client
    @client.create_bucket(bucket: @bucket)
  end

  def teardown
    @client.list_objects_v2(bucket: @bucket).contents.each do |entry|
      @client.delete_object(bucket: @bucket, key: entry.key)
    end
    @client.delete_bucket(bucket: @bucket)
    @store.close
  end

  def test_minio
    @store.ping
    file = @store.upload('photo', StringIO.new('hello'), INFO)
    reference = compare(file.fetch(:id))
    check_file(file, reference)
    check_headers(reference[:id])
    check_protection(reference)
    check_errors(reference)
  end

  def test_scope
    key = SecureRandom.uuid
    @client.put_object(bucket: @bucket, key:, body: 'other')
    assert_nil @store.get_file(key)
    assert_nil @store.head_file(key)
    @store.delete_file(key)
    assert_equal 'other', @client.get_object(bucket: @bucket, key:).body.read
  end

  private

  def compare(id)
    input = { bucket: @bucket, keyPrefix: PREFIX, id: }
    script = File.join(__dir__, '../reference/s3_uploads.mjs')
    output, status = Open3.capture2('node', script, stdin_data: JSON.generate(input))
    assert status.success?
    JSON.parse(output, symbolize_names: true)
  end

  def check_file(file, reference)
    check_metadata(file, reference)
    assert_equal reference[:text], @store.get_file(reference[:id]).read
    check_headers(file[:id])
  end

  def check_metadata(file, reference)
    head = @store.head_file(file[:id])
    assert_equal reference[:head].except(:lastModified), head.except(:lastModified)
    assert_equal Time.iso8601(reference[:head][:lastModified]), head[:lastModified]
    assert_equal reference[:size], file[:size]
  end

  def check_headers(id)
    head = @client.head_object(bucket: @bucket, key: id)
    assert_equal 'attachment', head.content_disposition
    assert_equal 'text/plain', head.content_type
    @store.delete_file(id)
    assert_nil @store.head_file(id)
    assert_nil @store.get_file(id)
  end

  def check_protection(reference)
    assert_equal reference[:protection], @store.describe_bucket_protection.except(:checkedAt)
    reference[:cases].each do |protection, expected|
      assert_equal expected, Molecule::Providers::BucketProtection.meets(protection, mode: 'COMPLIANCE', min_days: 30)
    end
  end

  def check_errors(reference)
    errors = [['bad', 1], ['GOVERNANCE', 0], ['COMPLIANCE', 1]].map do |mode, days|
      assert_raises(ArgumentError) do
        API.new(bucket: @bucket, object_lock: { mode:, retain_days: days }, checksum_algorithm: 'none')
      end.message
    end
    assert_equal reference[:errors], errors
  end
end
