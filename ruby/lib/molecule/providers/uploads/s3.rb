# frozen_string_literal: true

require 'aws-sdk-s3'
require 'securerandom'
require 'time'
require_relative '../../uploads'

module Molecule
  module Providers
    # Compare bucket defaults with the configured retention policy without modifying them.
    module BucketProtection
      def self.meets(protection, mode:, min_days:)
        reasons = []
        version = protection[:versioning]
        reasons << "versioning is #{version}, not Enabled" unless version == 'Enabled'
        lock = protection.fetch(:objectLock)
        if lock[:enabled]
          reasons.concat(retention(lock, mode, min_days))
        else
          reasons << 'object lock is not enabled on the bucket'
        end
        { ok: reasons.empty?, reasons: }
      end

      def self.retention(lock, mode, min_days)
        return ['the bucket has no default retention rule'] unless lock[:mode]

        reasons = []
        if mode == 'COMPLIANCE' && lock[:mode] != mode
          reasons << "default retention mode is #{lock[:mode]}, COMPLIANCE is required"
        end
        days = lock[:days].to_i + (lock[:years].to_i * 365)
        reasons << "default retention is #{days} days, at least #{min_days} are required" if days < min_days
        reasons
      end

      def describe_bucket_protection
        status = client.get_bucket_versioning(bucket:).status
        versioning = %w[Enabled Suspended].include?(status) ? status : 'off'
        { versioning:, objectLock: protection, checkedAt: Time.now.utc.iso8601(3) }
      end

      private

      def protection
        config = client.get_object_lock_configuration(bucket:).object_lock_configuration
        lock_options(config)
      rescue Aws::S3::Errors::ServiceError => e
        raise unless e.context.http_response.status_code == 404 && e.code != 'NoSuchBucket'

        { enabled: false }
      end

      def lock_options(config)
        defaults = config&.rule&.default_retention
        { enabled: config&.object_lock_enabled == 'Enabled', mode: defaults&.mode,
          days: defaults&.days, years: defaults&.years }.compact
      end

      def validate_lock(mode:, retain_days:)
        unless %w[COMPLIANCE GOVERNANCE].include?(mode)
          raise ArgumentError, "objectLock.mode must be 'COMPLIANCE' or 'GOVERNANCE' (got #{mode})."
        end
        unless retain_days.is_a?(Numeric) && retain_days.finite? && retain_days.positive?
          raise ArgumentError, "objectLock.retainDays must be a positive number (got #{retain_days})."
        end
        return unless @checksum == 'none'

        raise ArgumentError, "checksumAlgorithm 'none' cannot be combined with objectLock: " \
                             'S3 rejects an Object Lock upload without a checksum.'
      end
    end

    # Scope every object operation to the configured key prefix and generated UUIDs.
    class S3Uploads
      include BucketProtection

      ID = /\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/
      attr_reader :bucket

      def initialize(bucket:, key_prefix: '', object_lock: nil, checksum_algorithm: nil, **options)
        @bucket = bucket
        @prefix = key_prefix
        @lock = object_lock&.dup
        @checksum = checksum_algorithm
        validate_lock(**@lock) if @lock
        @storage_class = options.delete(:storage_class)
        @part_size = options.delete(:part_size_bytes)
        @options = { region: 'us-east-1', http_open_timeout: 10, http_read_timeout: 60, retry_limit: 2, **options }
      end

      def client = @client ||= Aws::S3::Client.new(**@options)
      def ping = client.head_bucket(bucket:)

      def close
        @client = nil
      end

      def upload(fieldname, stream, info)
        Uploads.check!(info)
        id = generate_id
        mimetype = info.fetch(:mimeType)[0, 255]
        object = Aws::S3::Object.new(bucket, id, client:)
        size = transfer(stream, object, mimetype)
        { id:, fieldname:, filename: info[:filename].to_s[0, 1023], encoding: info.fetch(:encoding)[0, 1023],
          mimetype:, size:, uploaded: true, location: object.public_url }
      end

      def abort_upload(file) = delete_file(file[:id])

      def delete_file(id)
        client.delete_object(bucket:, key: id) if valid?(id)
      end

      def get_file(id)
        client.get_object(bucket:, key: id).body if valid?(id)
      rescue Aws::S3::Errors::NoSuchKey
        nil
      end

      def head_file(id)
        return unless valid?(id)

        head = client.head_object(bucket:, key: id)
        { bytes: head.content_length || 0, etag: head.etag, lastModified: head.last_modified }.compact
      rescue Aws::S3::Errors::NotFound, Aws::S3::Errors::NoSuchKey
        ping
        nil
      end

      private

      def transfer(stream, object, mimetype)
        size = 0
        manager = Aws::S3::TransferManager.new(client:)
        manager.upload_stream(bucket:, key: object.key, **write_options(mimetype)) do |out|
          size = IO.copy_stream(stream, out)
        end
        size
      end

      def generate_id
        return "#{@prefix}#{SecureRandom.uuid}" unless bucket.to_s.empty?

        raise ArgumentError, 'S3 bucket is not set — pass `bucket` to createProvider() (@molecule/api-uploads-s3).'
      end

      def valid?(id)
        id.start_with?(@prefix) && id.bytesize <= 1024 && ID.match?(id.delete_prefix(@prefix))
      end

      def write_options(mimetype)
        options = { content_type: mimetype, content_disposition: 'attachment', storage_class: @storage_class,
                    part_size: @part_size }
        options[:checksum_algorithm] = @checksum unless @checksum == 'none'
        if @lock
          options[:checksum_algorithm] ||= 'CRC32'
          options[:object_lock_mode] = @lock[:mode]
          options[:object_lock_retain_until_date] = Time.now + (@lock.fetch(:retain_days) * 86_400)
        end
        options.compact
      end
    end
  end
end
