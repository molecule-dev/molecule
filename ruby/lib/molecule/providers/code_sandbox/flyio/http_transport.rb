# frozen_string_literal: true

require 'net/http'
require 'timeout'
require 'uri'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Injectable HTTP fetch normalization and Net::HTTP transport helper.
        module HttpTransport
          REDIRECT_CODES = %w[301 302 303 307 308].freeze

          # Low-level Net::HTTP execution with optional proxy, timeout, and redirect policy.
          module NetClient
            module_function

            def fetch(url, options)
              uri = URI.parse(url.to_s)
              method = (options[:method] || 'GET').to_s.upcase
              headers = (options[:headers] || {}).transform_keys(&:to_s)
              timeout_sec = options[:timeout_ms] ? options[:timeout_ms].to_f / 1000.0 : nil
              with_timeout(timeout_sec) { execute(uri, method, headers, options) }
            end

            def execute(uri, method, headers, options)
              request = build_request(uri, method, headers, options[:body])
              response = start_http(uri, options[:proxy], options[:timeout_ms]) { |http| http.request(request) }
              if options[:redirect] == 'error' && REDIRECT_CODES.include?(response.code)
                raise CausedError, "Unexpected HTTP redirect (#{response.code})"
              end

              response_hash(response)
            end

            def build_request(uri, method, headers, body)
              has_body = !body.nil?
              req = Net::HTTPGenericRequest.new(method, has_body, method != 'HEAD', uri.request_uri, headers)
              if body.respond_to?(:read)
                req.body_stream = body
              elsif has_body
                req.body = body
              end
              req
            end

            def start_http(uri, proxy, timeout_ms, &)
              opts = { use_ssl: uri.scheme == 'https' }
              if timeout_ms
                secs = [timeout_ms.to_f / 1000.0, 0.001].max
                opts[:open_timeout] = secs
                opts[:read_timeout] = secs
              end
              Net::HTTP.start(*proxy_args(uri, proxy), **opts, &)
            end

            def proxy_args(uri, proxy)
              return [uri.hostname, uri.port, :ENV] if proxy == :ENV
              return [uri.hostname, uri.port] unless proxy.is_a?(Hash)

              [uri.hostname, uri.port, proxy[:p_addr], proxy[:p_port], proxy[:p_user], proxy[:p_pass]]
            end

            def response_hash(response)
              status = response.code.to_i
              body = response.body.to_s
              { status:, ok: status.between?(200, 299),
                headers: response.each_header.to_h.transform_keys(&:downcase), body:, text: body }
            end

            def with_timeout(seconds, &block)
              return block.call unless seconds&.positive?

              Timeout.timeout(seconds, &block)
            end
          end

          module_function

          def invoke(fetch_impl, url, options = {})
            Support.check_aborted!(options[:signal])
            raw = dispatch(fetch_impl, url, options)
            Support.check_aborted!(options[:signal])
            normalize_response(raw)
          end

          def dispatch(fetch_impl, url, options)
            return NetClient.fetch(url, options) unless fetch_impl
            return call_proc(fetch_impl, url, options) if fetch_impl.respond_to?(:call)

            fetch_impl.request(url, **options)
          end

          def call_proc(fetch_impl, url, options)
            return fetch_impl.call(url, options) if accepts_positional_init?(fetch_impl)

            fetch_impl.call(url, **options)
          end

          def accepts_positional_init?(fetch_impl)
            callable = fetch_impl.respond_to?(:parameters) ? fetch_impl : fetch_impl.method(:call)
            params = callable.parameters
            return false if params.any? { |type, _| %i[key keyreq keyrest].include?(type) }

            params.count { |type, _| %i[req opt].include?(type) } >= 2 ||
              params.any? { |type, _| type == :rest }
          end

          def normalize_response(raw)
            return normalize_hash_response(raw) if raw.is_a?(Hash)

            status = raw.respond_to?(:status) ? raw.status.to_i : raw.code.to_i
            headers = normalize_headers(raw.respond_to?(:headers) ? raw.headers : {})
            body = extract_object_body(raw)
            { status:, ok: status.between?(200, 299), headers:, body:, text: body.to_s }
          end

          def normalize_hash_response(raw)
            status = (raw[:status] || raw['status'] || 200).to_i
            headers = normalize_headers(raw[:headers] || raw['headers'] || {})
            body = extract_hash_body(raw)
            { status:, ok: raw.fetch(:ok, status.between?(200, 299)), headers:, body:, text: body.to_s }
          end

          def extract_hash_body(raw)
            return raw[:text] if raw.key?(:text)
            return raw['text'] if raw.key?('text')

            raw[:body] || raw['body'] || ''
          end

          def extract_object_body(raw)
            return raw.text if raw.respond_to?(:text)
            return raw.body if raw.respond_to?(:body)

            ''
          end

          def normalize_headers(headers)
            return {} unless headers
            return headers.each_header.to_h.transform_keys(&:downcase) if headers.respond_to?(:each_header)
            return headers.transform_keys { |k| k.to_s.downcase } if headers.is_a?(Hash)

            headers
          end

          def header_value(headers, name)
            return nil unless headers

            down = name.downcase
            return headers.get(down) if headers.respond_to?(:get)
            return headers[down] || headers[down.to_sym] if headers.is_a?(Hash)

            headers[down]
          end
        end
      end
    end
  end
end
