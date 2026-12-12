# frozen_string_literal: true

require 'base64'
require 'digest'
require 'rexml/document'
require 'stringio'
require 'time'
require 'uri'
require_relative '../../../utilities/proxy_agent'
require_relative 'http_transport'
require_relative 'sigv4'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # S3/Tigris template object storage resolution and pure-Ruby SigV4 client.
        module Storage
          DEFAULT_TEMPLATE_PREFIX = 'molecule-sandbox-templates'
          DEFAULT_TEMPLATE_REGION = 'auto'
          MAX_PRESIGN_EXPIRY_SECONDS = 7 * 24 * 60 * 60

          module_function

          def resolve_setting(configured, names, env)
            explicit = configured.to_s.strip
            return explicit unless explicit.empty?

            names.each do |name|
              value = env[name].to_s.strip
              return value unless value.empty?
            end
            nil
          end

          def resolve_template_storage(config, env: ENV)
            bucket = resolve_setting(Support.fetch_opt(config, :templateBucket, :template_bucket),
                                     %w[SANDBOX_TEMPLATE_BUCKET BUCKET_NAME], env)
            access_key = resolve_setting(Support.fetch_opt(config, :templateAccessKeyId, :template_access_key_id),
                                         %w[SANDBOX_TEMPLATE_ACCESS_KEY_ID AWS_ACCESS_KEY_ID], env)
            secret_key = resolve_setting(
              Support.fetch_opt(config, :templateSecretAccessKey, :template_secret_access_key),
              %w[SANDBOX_TEMPLATE_SECRET_ACCESS_KEY AWS_SECRET_ACCESS_KEY], env
            )
            return nil unless bucket && access_key && secret_key

            build_resolved_settings(config, { bucket:, accessKeyId: access_key, secretAccessKey: secret_key }, env)
          end

          def build_resolved_settings(config, base, env)
            raw_fps = Support.fetch_opt(config, :templateForcePathStyle, :template_force_path_style)
            fps = resolve_setting(raw_fps&.to_s, %w[SANDBOX_TEMPLATE_FORCE_PATH_STYLE], env)
            prefix = resolve_setting(Support.fetch_opt(config, :templatePrefix, :template_prefix),
                                     %w[SANDBOX_TEMPLATE_PREFIX], env) || DEFAULT_TEMPLATE_PREFIX
            base.merge(resolve_optional_storage_fields(config, env))
                .merge(forcePathStyle: fps == 'true', prefix: prefix.sub(%r{/+\z}, ''))
          end

          def resolve_optional_storage_fields(config, env)
            {
              endpoint: resolve_setting(Support.fetch_opt(config, :templateEndpoint, :template_endpoint),
                                        %w[SANDBOX_TEMPLATE_ENDPOINT AWS_ENDPOINT_URL_S3], env),
              region: resolve_setting(Support.fetch_opt(config, :templateRegion, :template_region),
                                      %w[SANDBOX_TEMPLATE_REGION AWS_REGION], env) || DEFAULT_TEMPLATE_REGION,
              sessionToken: resolve_setting(Support.fetch_opt(config, :templateSessionToken, :template_session_token),
                                            %w[SANDBOX_TEMPLATE_SESSION_TOKEN AWS_SESSION_TOKEN], env)
            }
          end

          def create_template_store(config, env: ENV, fetch: nil, http: nil, now: nil)
            settings = resolve_template_storage(config, env:)
            return nil unless settings

            S3ObjectStore.new(settings, env:, fetch: fetch || http, now:)
          end
        end

        # Minimal IO wrapper yielding chunks from an Enumerable with abort checking for Net::HTTP body_stream.
        class ChunkStreamIO
          def initialize(iterable, signal = nil)
            @enum = iterable.is_a?(String) ? [iterable].each : iterable.to_enum
            @signal = signal
            @buffer = +''.b
            @eof = false
          end

          def read(length = nil, outbuf = nil)
            Support.check_aborted!(@signal)
            return read_all(outbuf) if length.nil?

            fill_buffer(length)
            return nil if @buffer.empty? && @eof

            chunk = @buffer.slice!(0, length)
            outbuf ? outbuf.replace(chunk) : chunk
          end

          private

          def read_all(outbuf)
            fill_buffer(nil)
            chunk = @buffer.dup
            @buffer.clear
            outbuf ? outbuf.replace(chunk) : chunk
          end

          def fill_buffer(target)
            until @eof || (target && @buffer.bytesize >= target)
              Support.check_aborted!(@signal)
              @buffer << @enum.next.to_s.b
            end
          rescue StopIteration
            @eof = true
          end
        end

        # S3 XML parsing/building, date normalization, and URI addressing helpers.
        module S3Support
          module_function

          def build_uri(settings, encoded_key)
            base = URI.parse(settings[:endpoint] || "https://s3.#{settings[:region]}.amazonaws.com")
            if settings[:forcePathStyle]
              path = encoded_key.empty? ? "/#{settings[:bucket]}" : "/#{settings[:bucket]}/#{encoded_key}"
              URI.parse("#{base.scheme}://#{SigV4.host_header(base)}#{path}")
            else
              path = encoded_key.empty? ? '/' : "/#{encoded_key}"
              URI.parse("#{base.scheme}://#{settings[:bucket]}.#{SigV4.host_header(base)}#{path}")
            end
          end

          def parse_list_xml(xml)
            doc = REXML::Document.new(xml.to_s)
            objects = doc.elements.collect('ListBucketResult/Contents') { |el| parse_contents_entry(el) }.compact
            truncated = doc.elements['ListBucketResult/IsTruncated']&.text == 'true'
            next_token = doc.elements['ListBucketResult/NextContinuationToken']&.text
            { objects:, truncated:, next_token: }
          end

          def parse_contents_entry(elem)
            key = elem.elements['Key']&.text
            return nil if key.to_s.empty?

            size = elem.elements['Size']&.text.to_i
            { key:, size:, lastModified: format_iso_date(elem.elements['LastModified']&.text) }
          end

          def format_iso_date(raw)
            return nil if raw.to_s.empty?

            Time.iso8601(raw).utc.iso8601(3)
          rescue ArgumentError
            raw
          end

          def parse_http_date(raw)
            return nil if raw.to_s.strip.empty?

            Time.httpdate(raw).utc.iso8601(3)
          rescue ArgumentError
            raw
          end

          def build_delete_xml(keys)
            items = keys.map { |k| "<Object><Key>#{REXML::Text.normalize(k)}</Key></Object>" }.join
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Delete><Quiet>true</Quiet>#{items}</Delete>"
          end

          def not_found_response?(res)
            res[:status] == 404 || res[:text].to_s.include?('<Code>NoSuchKey</Code>') ||
              res[:text].to_s.include?('<Code>NotFound</Code>')
          end

          def collect_stream_bytes(body, signal)
            buf = +''.b
            (body.is_a?(String) ? [body] : body).each do |chunk|
              Support.check_aborted!(signal)
              buf << chunk.to_s.b
            end
            buf
          end
        end

        # Pure-Ruby S3/Tigris object store implementing ListV2, Head, Get, Put, PutStream, DeleteObjects, and Presign.
        class S3ObjectStore
          attr_reader :describe, :bucket, :prefix, :proxy_url

          def initialize(settings, env: ENV, fetch: nil, now: nil)
            @settings = settings
            @bucket = settings[:bucket]
            @prefix = settings[:prefix]
            @describe = "s3://#{@bucket}/#{@prefix} at #{settings[:endpoint] || "region #{settings[:region]}"}"
            @fetch = fetch
            @now = now
            target = settings[:endpoint] || "https://s3.#{settings[:region]}.amazonaws.com"
            @proxy_agent = Molecule::Utilities::ProxyAgent.get_proxy_agent(target, env:)
            @proxy_url = @proxy_agent&.proxy_url
          end

          def list(search_prefix)
            objects = []
            token = nil
            loop do
              page = fetch_list_page(search_prefix, token)
              objects.concat(page[:objects])
              token = page[:truncated] ? page[:next_token] : nil
              break unless token
            end
            objects
          end

          def head(key)
            res = signed_request('HEAD', object_uri(key))
            return nil if S3Support.not_found_response?(res)

            raise_s3_error!('HEAD', key, res) unless res[:ok]

            { key:, size: HttpTransport.header_value(res[:headers], 'content-length').to_i,
              lastModified: S3Support.parse_http_date(HttpTransport.header_value(res[:headers], 'last-modified')) }
          end

          def get_text(key)
            res = signed_request('GET', object_uri(key))
            return nil if S3Support.not_found_response?(res)

            raise_s3_error!('GET', key, res) unless res[:ok]

            res[:text].to_s
          end

          def put_text(key, body, content_type)
            bytes = body.to_s.b
            headers = { 'content-type' => content_type, 'content-length' => bytes.bytesize.to_s }
            res = signed_request('PUT', object_uri(key), headers:, body: bytes, payload_hash: SigV4.sha256_hex(bytes))
            raise_s3_error!('PUT', key, res) unless res[:ok]
          end

          def put_stream(key, body, length, signal = nil)
            Support.check_aborted!(signal)
            headers = { 'content-length' => length.to_s }
            stream = @fetch ? S3Support.collect_stream_bytes(body, signal) : ChunkStreamIO.new(body, signal)
            res = signed_request('PUT', object_uri(key), headers:, body: stream,
                                                         payload_hash: SigV4::UNSIGNED_PAYLOAD, signal:)
            raise_s3_error!('PUT', key, res) unless res[:ok]
          end

          def remove(keys)
            Array(keys).each_slice(1000) do |batch|
              next if batch.empty?

              delete_batch!(batch)
            end
          end

          def presign_put(key, expires_in_seconds) = presign('PUT', key, expires_in_seconds)
          def presign_get(key, expires_in_seconds) = presign('GET', key, expires_in_seconds)

          private

          def presign(method, key, expires_in_seconds)
            SigV4.presign_url(method:, uri: object_uri(key), credentials: @settings,
                              expires_in: expires_in_seconds.to_i.clamp(1, Storage::MAX_PRESIGN_EXPIRY_SECONDS),
                              now: @now)
          end

          def delete_batch!(batch)
            xml = S3Support.build_delete_xml(batch)
            headers = { 'content-type' => 'application/xml', 'content-length' => xml.bytesize.to_s,
                        'content-md5' => Base64.strict_encode64(Digest::MD5.digest(xml)) }
            res = signed_request('POST', bucket_uri('delete' => ''), headers:, body: xml,
                                                                     payload_hash: SigV4.sha256_hex(xml))
            raise_s3_error!('DELETE', batch.first, res) unless res[:ok]
          end

          def object_uri(key)
            encoded = key.to_s.split('/', -1).map { |seg| SigV4.uri_encode(seg) }.join('/')
            S3Support.build_uri(@settings, encoded)
          end

          def bucket_uri(params = {})
            uri = S3Support.build_uri(@settings, '')
            uri.query = SigV4.canonical_query(params.to_a) unless params.empty?
            uri
          end

          def signed_request(method, uri, **opts)
            hash = opts[:payload_hash] || SigV4.sha256_hex(opts[:body] || '')
            signed = SigV4.sign_headers(method:, uri:, credentials: @settings,
                                        headers: opts[:headers] || {}, payload_hash: hash, now: @now)
            HttpTransport.invoke(@fetch, uri.to_s, method:, headers: signed, body: opts[:body],
                                                   signal: opts[:signal], proxy: @proxy_agent&.net_http_options)
          end

          def fetch_list_page(search_prefix, token)
            params = { 'list-type' => '2', 'prefix' => search_prefix }
            params['continuation-token'] = token if token
            res = signed_request('GET', bucket_uri(params))
            raise_s3_error!('LIST', search_prefix, res) unless res[:ok]

            S3Support.parse_list_xml(res[:text])
          end

          def raise_s3_error!(operation, key, res)
            raise CausedError, "S3 #{operation} #{key} failed (HTTP #{res[:status]}): #{res[:text].to_s[0, 300]}"
          end
        end
      end
    end
  end
end
