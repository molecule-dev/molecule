# frozen_string_literal: true

require 'base64'
require 'digest'
require 'json'
require 'net/http'
require 'openssl'
require 'time'
require 'uri'
require_relative '../../utilities/proxy_agent'

module Molecule
  module Providers
    module Ocr
      # Error raised when AWS Textract returns a non-2xx service error.
      class TextractServiceError < StandardError
        attr_reader :name, :status_code

        def initialize(name, message, status_code: nil)
          @name = name
          @status_code = status_code
          super(message)
        end
      end

      # AWS Signature Version 4 signer for Amazon Textract AWS JSON 1.1 calls.
      module TextractSigV4
        ALGORITHM = 'AWS4-HMAC-SHA256'
        SERVICE = 'textract'

        module_function

        def sign(request, credentials:, region:, now: Time.now.utc)
          amz_date = now.strftime('%Y%m%dT%H%M%SZ')
          date_stamp = amz_date[0, 8]
          headers = prepare_headers(request[:uri], request[:headers], amz_date, credentials[:sessionToken])
          scope = "#{date_stamp}/#{region}/#{SERVICE}/aws4_request"
          canonical = canonical_request(request[:uri], headers, request[:body])
          sig = compute_signature(credentials[:secretAccessKey], date_stamp, region,
                                  string_to_sign(amz_date, scope, canonical))
          headers.merge('authorization' => auth_header(credentials[:accessKeyId], scope, headers, sig))
        end

        def prepare_headers(uri, headers, amz_date, token)
          host = default_port?(uri) ? uri.host : "#{uri.host}:#{uri.port}"
          merged = headers.transform_keys(&:downcase).merge('host' => host, 'x-amz-date' => amz_date)
          merged['x-amz-security-token'] = token if token && !token.empty?
          merged
        end

        def default_port?(uri)
          (uri.scheme == 'https' && uri.port == 443) || (uri.scheme == 'http' && uri.port == 80)
        end

        def canonical_request(uri, headers, body)
          path = uri.path.empty? ? '/' : uri.path
          names = headers.keys.sort
          canonical = names.map { |name| "#{name}:#{headers[name].to_s.strip}\n" }.join
          ['POST', path, uri.query.to_s, canonical, names.join(';'), Digest::SHA256.hexdigest(body)].join("\n")
        end

        def string_to_sign(amz_date, scope, canonical)
          [ALGORITHM, amz_date, scope, Digest::SHA256.hexdigest(canonical)].join("\n")
        end

        def compute_signature(secret_key, date_stamp, region, to_sign)
          k_date = hmac("AWS4#{secret_key}", date_stamp)
          k_region = hmac(k_date, region)
          k_service = hmac(k_region, SERVICE)
          k_signing = hmac(k_service, 'aws4_request')
          OpenSSL::HMAC.hexdigest('SHA256', k_signing, to_sign)
        end

        def auth_header(access_key, scope, headers, signature)
          signed = headers.keys.sort.join(';')
          "#{ALGORITHM} Credential=#{access_key}/#{scope}, SignedHeaders=#{signed}, Signature=#{signature}"
        end

        def hmac(key, data) = OpenSSL::HMAC.digest('SHA256', key, data)
      end

      # Pure-Ruby HTTP client for Amazon Textract DetectDocumentText.
      class TextractClient
        CONTENT_TYPE = 'application/x-amz-json-1.1'

        attr_reader :region, :endpoint

        def initialize(region:, endpoint:, credentials: nil, transport: nil)
          @region = region
          @endpoint = endpoint
          @credentials = credentials&.transform_keys(&:to_sym)
          @transport = transport
        end

        def detect_document_text(bytes)
          body = JSON.generate(Document: { Bytes: Base64.strict_encode64(bytes.b) })
          uri = URI(@endpoint)
          headers = signed_headers(uri, body)
          status, raw = @transport ? @transport.call(uri.to_s, headers, body) : perform_http(uri, headers, body)
          parse_response(status, raw)
        end

        private

        def signed_headers(uri, body)
          base = { 'content-type' => CONTENT_TYPE, 'x-amz-target' => 'Textract.DetectDocumentText' }
          creds = resolve_credentials
          return base unless creds

          TextractSigV4.sign({ uri:, headers: base, body: }, credentials: creds, region: @region)
        end

        def resolve_credentials
          return @credentials if @credentials

          key = ENV.fetch('AWS_ACCESS_KEY_ID', nil)
          secret = ENV.fetch('AWS_SECRET_ACCESS_KEY', nil)
          return nil unless key && secret

          { accessKeyId: key, secretAccessKey: secret, sessionToken: ENV.fetch('AWS_SESSION_TOKEN', nil) }
        end

        def perform_http(uri, headers, body)
          proxy = Utilities::ProxyAgent.get_proxy_agent(uri.to_s)
          request = Net::HTTP::Post.new(uri.request_uri, headers)
          request.body = body
          response = start_http(uri, proxy) { |http| http.request(request) }
          [response.code.to_i, response.body.to_s]
        end

        def start_http(uri, proxy, &)
          opts = { use_ssl: uri.scheme == 'https', open_timeout: 5, read_timeout: 30 }
          return Net::HTTP.start(uri.host, uri.port, **opts, &) unless proxy

          p_opts = proxy.net_http_options
          Net::HTTP.start(uri.host, uri.port, p_opts[:p_addr], p_opts[:p_port],
                          p_opts[:p_user], p_opts[:p_pass], **opts, &)
        end

        def parse_response(status, raw)
          parsed = raw.empty? ? {} : JSON.parse(raw)
          return parsed if status.between?(200, 299)

          raw_type = (parsed['__type'] || parsed['code'] || 'TextractError').to_s
          name = raw_type.split('#').last
          message = parsed['message'] || parsed['Message'] || "Textract error (#{name})"
          raise TextractServiceError.new(name, message, status_code: status)
        end
      end
    end
  end
end
