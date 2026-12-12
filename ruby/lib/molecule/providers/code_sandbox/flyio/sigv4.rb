# frozen_string_literal: true

require 'openssl'
require 'uri'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Pure-Ruby OpenSSL HMAC-SHA256 AWS Signature Version 4 signing and presigning for S3/Tigris.
        module SigV4
          ALGORITHM = 'AWS4-HMAC-SHA256'
          SERVICE = 's3'
          UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'

          # Canonical request and cryptographic key derivation helpers for SigV4.
          module Canonical
            module_function

            def uri_encode(value, encode_slash: true)
              pattern = encode_slash ? /[^A-Za-z0-9\-_.~]/ : %r{[^A-Za-z0-9\-_.~/]}
              value.to_s.b.gsub(pattern) { |ch| format('%%%02X', ch.ord) }
            end

            def sha256_hex(data) = OpenSSL::Digest::SHA256.hexdigest(data.to_s)
            def hmac(key, data) = OpenSSL::HMAC.digest('SHA256', key, data)

            def signing_key(secret_access_key, date_stamp, region)
              k_date = hmac("AWS4#{secret_access_key}", date_stamp)
              k_region = hmac(k_date, region)
              k_service = hmac(k_region, SERVICE)
              hmac(k_service, 'aws4_request')
            end

            def host_header(uri)
              default = uri.scheme == 'https' ? 443 : 80
              uri.port && uri.port != default ? "#{uri.host}:#{uri.port}" : uri.host
            end

            def path(raw_path)
              return '/' if raw_path.nil? || raw_path.empty?

              encoded = raw_path.split('/', -1).map { |seg| uri_encode(URI.decode_www_form_component(seg)) }.join('/')
              encoded.start_with?('/') ? encoded : "/#{encoded}"
            end

            def query(params)
              params.map { |k, v| [uri_encode(k), uri_encode(v)] }
                    .sort_by { |k, v| [k, v] }
                    .map { |k, v| "#{k}=#{v}" }
                    .join('&')
            end

            def headers(raw_headers)
              pairs = raw_headers.map { |k, v| [k.to_s.downcase, v.to_s.strip.gsub(/\s+/, ' ')] }.sort_by(&:first)
              [pairs.map { |k, v| "#{k}:#{v}\n" }.join, pairs.map(&:first).join(';')]
            end

            def query_pairs(uri)
              return [] if uri.query.nil? || uri.query.empty?

              uri.query.split('&').map do |pair|
                key, val = pair.split('=', 2)
                [URI.decode_www_form_component(key.to_s), URI.decode_www_form_component(val.to_s)]
              end
            end

            def compute_signature(spec, credentials, stamps)
              scope = "#{stamps[:date]}/#{credentials[:region]}/#{SERVICE}/aws4_request"
              string_to_sign = [ALGORITHM, stamps[:amz_date], scope, sha256_hex(canonical_request(spec))].join("\n")
              key = signing_key(credentials[:secretAccessKey], stamps[:date], credentials[:region])
              OpenSSL::HMAC.hexdigest('SHA256', key, string_to_sign)
            end

            def canonical_request(spec)
              [spec[:method].to_s.upcase, path(spec[:uri].path), query(spec[:query]),
               spec[:canon_hdrs], spec[:signed_hdrs], spec[:payload]].join("\n")
            end
          end

          module_function

          def uri_encode(value, encode_slash: true) = Canonical.uri_encode(value, encode_slash:)
          def sha256_hex(data) = Canonical.sha256_hex(data)
          def host_header(uri) = Canonical.host_header(uri)
          def canonical_query(params) = Canonical.query(params)

          def sign_headers(method:, uri:, credentials:, headers: {}, **opts)
            stamps = timestamps(opts[:now])
            payload = opts[:payload_hash] || UNSIGNED_PAYLOAD
            all_headers = build_signed_headers(uri, headers, stamps[:amz_date], payload, credentials[:sessionToken])
            canon_hdrs, signed_hdrs = Canonical.headers(all_headers)
            spec = { method:, uri:, query: Canonical.query_pairs(uri), canon_hdrs:, signed_hdrs:, payload: }
            sig = Canonical.compute_signature(spec, credentials, stamps)
            all_headers.merge('authorization' => auth_header(credentials, stamps[:date], signed_hdrs, sig))
          end

          def presign_url(method:, uri:, credentials:, expires_in:, now: nil)
            stamps = timestamps(now)
            params = presign_query_params(credentials, stamps, expires_in)
            canon_hdrs, signed_hdrs = Canonical.headers('host' => host_header(uri))
            spec = { method:, uri:, query: params, canon_hdrs:, signed_hdrs:, payload: UNSIGNED_PAYLOAD }
            sig = Canonical.compute_signature(spec, credentials, stamps)
            base = "#{uri.scheme}://#{host_header(uri)}#{uri.path.empty? ? '/' : uri.path}"
            "#{base}?#{Canonical.query(params)}&X-Amz-Signature=#{sig}"
          end

          def timestamps(now)
            time = Support.now_time(now)
            { amz_date: time.strftime('%Y%m%dT%H%M%SZ'), date: time.strftime('%Y%m%d') }
          end

          def auth_header(credentials, date_stamp, signed_hdrs, signature)
            scope = "#{date_stamp}/#{credentials[:region]}/#{SERVICE}/aws4_request"
            "#{ALGORITHM} Credential=#{credentials[:accessKeyId]}/#{scope}, " \
              "SignedHeaders=#{signed_hdrs}, Signature=#{signature}"
          end

          def build_signed_headers(uri, headers, amz_date, payload, session_token)
            merged = headers.transform_keys { |k| k.to_s.downcase }
            merged['host'] = host_header(uri)
            merged['x-amz-date'] = amz_date
            merged['x-amz-content-sha256'] = payload
            merged['x-amz-security-token'] = session_token if session_token
            merged
          end

          def presign_query_params(credentials, stamps, expires_in)
            scope = "#{stamps[:date]}/#{credentials[:region]}/#{SERVICE}/aws4_request"
            params = [
              ['X-Amz-Algorithm', ALGORITHM], ['X-Amz-Credential', "#{credentials[:accessKeyId]}/#{scope}"],
              ['X-Amz-Date', stamps[:amz_date]], ['X-Amz-Expires', expires_in.to_s],
              %w[X-Amz-SignedHeaders host]
            ]
            params << ['X-Amz-Security-Token', credentials[:sessionToken]] if credentials[:sessionToken]
            params
          end
        end
      end
    end
  end
end
