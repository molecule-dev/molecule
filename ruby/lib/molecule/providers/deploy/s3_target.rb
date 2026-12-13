# frozen_string_literal: true

require 'aws-sdk-s3'
require 'digest'
require 'json'
require 'time'
require_relative '../../http'
require_relative 's3_content_types'

module Molecule
  module Providers
    module Deploy
      # Request validation and S3 listing/deletion helpers for static-site releases.
      module S3TargetHelpers
        ID_RE = /\A[A-Za-z0-9_-]{1,128}\z/
        IMMUTABLE = 'public, max-age=31536000, immutable'

        # Machine-readable coded error matching @molecule/api-deploy-target-s3.
        class CodedError < StandardError
          attr_reader :code

          def initialize(message, code)
            super(message)
            @code = code
          end
        end

        private

        def validate_id!(value, label)
          return if value.is_a?(String) && ID_RE.match?(value)

          raise CodedError.new("Invalid #{label} \"#{value}\"", 'invalid-request')
        end

        def normalize_base(base_path)
          return nil if base_path.nil?

          trimmed = base_path.strip.sub(%r{/+\z}, '')
          return nil if trimmed.empty?
          if !trimmed.start_with?('/') || !S3ContentTypes.invalid_site_path(trimmed).nil?
            raise CodedError.new("Invalid basePath \"#{base_path}\"", 'invalid-request')
          end

          trimmed
        end

        def validate_files!(files)
          if files.empty?
            raise CodedError.new('A static deploy needs the build output, and none was given', 'invalid-request')
          end

          seen = Set.new
          files.each { |file| validate_file!(file, seen) }
          return if seen.include?('/index.html')

          raise CodedError.new(
            'The build output has no /index.html, so the site would have no page to serve — ' \
            'check that the build wrote its output where the deploy reads it', 'invalid-request'
          )
        end

        def validate_file!(file, seen)
          problem = S3ContentTypes.invalid_site_path(file[:path])
          raise CodedError.new("Invalid file path \"#{file[:path]}\": #{problem}", 'invalid-request') if problem
          if seen.include?(file[:path])
            raise CodedError.new("File \"#{file[:path]}\" is listed twice", 'invalid-request')
          end

          seen.add(file[:path])
        end

        def build_manifest_files(files, root)
          entries = {}
          bytes = 0
          files.each do |file|
            entry = manifest_entry(file, root)
            entries[file[:path]] = entry
            bytes += entry[:size]
          end
          [entries, bytes]
        end

        def manifest_entry(file, root)
          if "#{root}files#{file[:path]}".bytesize > 1024
            raise CodedError.new('The file path exceeds the S3 key length limit', 'invalid-request')
          end

          body = file[:body].to_s.b
          { contentType: S3ContentTypes.content_type_for(file[:path], file[:contentType]),
            size: body.bytesize, etag: Digest::SHA256.hexdigest(body)[0, 32] }
        end

        def storage_status(error)
          return error.context.http_response.status_code if error.respond_to?(:context) && error.context
          return error.status if error.respond_to?(:status)

          nil
        end

        def list_keys(prefix)
          keys = []
          token = nil
          loop do
            page = s3.list_objects_v2(bucket: @bucket, prefix:, continuation_token: token)
            Array(page.contents).each { |item| keys << item.key if item.key }
            token = page.is_truncated ? page.next_continuation_token : nil
            break unless token
          end
          keys
        end

        def delete_keys(keys)
          keys.each_slice(1000) do |batch|
            result = s3.delete_objects(bucket: @bucket,
                                       delete: { objects: batch.map { |key| { key: } }, quiet: true })
            raise_delete_errors(Array(result.errors), batch.length)
          end
        end

        def raise_delete_errors(errors, batch_size)
          return if errors.empty?

          first = errors.first
          raise "Could not delete #{errors.length} of #{batch_size} objects " \
                "(first: #{first.key} — #{first.code} #{first.message})"
        end

        def public_url(key)
          "#{@public_base}/#{key.split('/', -1).map { |seg| Molecule::HTTP.encode(seg) }.join('/')}"
        end
      end

      # Release upload, cancellation cleanup and S3 client construction helpers.
      module S3TargetUpload
        private

        def ensure_new_release!(manifest_key)
          s3.head_object(bucket: @bucket, key: manifest_key)
          raise S3TargetHelpers::CodedError.new('The static release already exists', 'release-exists')
        rescue StandardError => e
          raise unless storage_status(e) == 404
        end

        def notify_publishing(request, count, bytes, root)
          safe_call { request[:onPhase]&.call('publishing') }
          mb = format('%.2f', bytes / 1024.0 / 1024.0)
          msg = "[deploy-target:#{@name}] Uploading #{count} files (#{mb} MB) to #{@bucket}/#{root}"
          safe_call { request[:log]&.call(msg) }
        end

        def upload_release(request, ctx)
          written = []
          upload_files(request, ctx, written)
          manifest = { format: 'molecule-static-site/1', siteId: request[:siteId], releaseId: request[:releaseId],
                       publishedAt: Time.now.utc.iso8601(3), routing: ctx[:routing], files: ctx[:manifest_files] }
          put_object!("#{ctx[:root]}manifest.json", JSON.generate(manifest), 'application/json; charset=utf-8', written)
        rescue StandardError => e
          abandon(request, ctx[:root], written)
          raise e
        end

        def upload_files(request, ctx, written)
          ctx[:files].each_with_index do |file, idx|
            check_cancelled!(request) if (idx % 32).zero?
            ctype = ctx[:manifest_files].fetch(file[:path]).fetch(:contentType)
            put_object!("#{ctx[:root]}files#{file[:path]}", file[:body].to_s.b, ctype, written)
          end
          check_cancelled!(request)
        end

        def check_cancelled!(request)
          raise S3TargetHelpers::CodedError.new('Deployment cancelled', 'cancelled') if request[:isCancelled]&.call
        end

        def put_object!(key, body, content_type, written)
          s3.put_object(bucket: @bucket, key:, body:, content_type:,
                        cache_control: S3TargetHelpers::IMMUTABLE, if_none_match: '*')
          written << key
        rescue StandardError => e
          if storage_status(e) == 412
            raise S3TargetHelpers::CodedError.new('An immutable release object already exists', 'release-exists')
          end

          raise
        end

        def abandon(request, root, written)
          delete_keys(written)
        rescue StandardError => e
          msg = "[deploy-target:#{@name}] Could not remove the partial release #{root}: #{e.message}"
          safe_call { request[:log]&.call(msg) }
        end

        def s3
          return @client if @client

          @client = Aws::S3::Client.new(**s3_options)
        end

        def s3_options
          opts = { region: @config[:region] || 'auto', retry_limit: 2,
                   http_open_timeout: (@config[:connectionTimeoutMs] || 10_000) / 1000.0,
                   http_read_timeout: (@config[:socketTimeoutMs] || 60_000) / 1000.0 }
          opts[:endpoint] = @config[:endpoint] unless @config[:endpoint].to_s.empty?
          opts[:force_path_style] = true if @config[:forcePathStyle]
          add_credentials(opts)
        end

        def add_credentials(opts)
          return opts if @config[:accessKeyId].to_s.empty? || @config[:secretAccessKey].to_s.empty?

          opts.merge(access_key_id: @config[:accessKeyId], secret_access_key: @config[:secretAccessKey])
        end

        def safe_call
          yield
        rescue StandardError
          nil
        end
      end

      # S3-compatible immutable static-site deploy target.
      class S3Target
        include S3TargetHelpers
        include S3TargetUpload

        attr_reader :name, :hosts

        def self.from_env(env = ENV)
          bucket = env['DEPLOY_TARGET_S3_BUCKET']
          public_url = env['DEPLOY_TARGET_S3_PUBLIC_URL']
          if bucket.to_s.empty? || public_url.to_s.empty?
            raise 'The S3 deploy target is not configured: set DEPLOY_TARGET_S3_BUCKET and ' \
                  'DEPLOY_TARGET_S3_PUBLIC_URL (plus DEPLOY_TARGET_S3_ENDPOINT and credentials ' \
                  'for an S3-compatible store).'
          end

          new(env_config(env, bucket, public_url))
        end

        def self.env_config(env, bucket, public_url)
          {
            bucket:, publicBaseUrl: public_url, endpoint: env['DEPLOY_TARGET_S3_ENDPOINT'],
            region: env['DEPLOY_TARGET_S3_REGION'], accessKeyId: env['DEPLOY_TARGET_S3_ACCESS_KEY_ID'],
            secretAccessKey: env['DEPLOY_TARGET_S3_SECRET_ACCESS_KEY'],
            forcePathStyle: env['DEPLOY_TARGET_S3_FORCE_PATH_STYLE'] == 'true'
          }
        end

        def initialize(config)
          raise 'createS3DeployTarget: `bucket` is required' if config[:bucket].to_s.empty?
          raise 'createS3DeployTarget: `publicBaseUrl` is required' if config[:publicBaseUrl].to_s.empty?

          @config = config
          @bucket = config[:bucket]
          @public_base = config[:publicBaseUrl].sub(%r{/+\z}, '')
          @key_prefix = normalize_prefix(config[:keyPrefix])
          @name = config[:name] || 's3'
          @hosts = 'static-files'
          @client = config[:client]
        end

        def deploy(request)
          site_id, release_id, files, routing = validate_request!(request)
          root = "#{@key_prefix}#{site_id}/#{release_id}/"
          manifest_files, bytes = build_manifest_files(files, root)
          ensure_new_release!("#{root}manifest.json")
          notify_publishing(request, files.length, bytes, root)
          upload_release(request, { root:, files:, manifest_files:, routing: })
          build_release(site_id, release_id, root, { routing:, file_count: files.length, bytes: })
        end

        def remove(site_id, options = {})
          validate_id!(site_id, 'siteId')
          keep = Set.new(Array(options[:keepReleaseIds]))
          root = "#{@key_prefix}#{site_id}/"
          keys = list_keys(root).reject { |key| keep.include?(key.delete_prefix(root).split('/').first) }
          delete_keys(keys)
          nil
        end

        private

        def validate_request!(request)
          validate_id!(request[:siteId], 'siteId')
          validate_id!(request[:releaseId], 'releaseId')
          files = Array(request[:files])
          validate_files!(files)
          routing = { basePath: normalize_base(request.dig(:routing, :basePath)),
                      unmatchedPaths: request.dig(:routing, :unmatchedPaths) }
          [request[:siteId], request[:releaseId], files, routing]
        end

        def normalize_prefix(raw)
          prefix = (raw.nil? ? 'sites/' : raw).sub(%r{\A/+}, '').sub(%r{/+\z}, '')
          prefix.empty? ? '' : "#{prefix}/"
        end

        def build_release(site_id, release_id, root, meta)
          {
            target: @name, siteId: site_id, releaseId: release_id,
            origin: { kind: 'static-files', filesBaseUrl: "#{public_url("#{root}files")}/",
                      manifestUrl: public_url("#{root}manifest.json") },
            url: nil, routing: meta[:routing], fileCount: meta[:file_count], bytes: meta[:bytes]
          }
        end
      end
    end
  end
end
