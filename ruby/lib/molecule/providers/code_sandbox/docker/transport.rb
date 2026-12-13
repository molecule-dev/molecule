# frozen_string_literal: true

require 'json'
require_relative 'endpoint'
require_relative 'http_wire'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Response parsing and size-limit enforcement for Docker Engine API replies.
        module TransportResponse
          MAX_RAW_RESPONSE = 50 * 1024 * 1024

          module_function

          def handle_json_response(method, path, res)
            status = Support.fetch_key(res, :status).to_i
            body = Support.fetch_key(res, :body)
            raise Support.api_error(method, path, status, stringify_body(body)) if status >= 400
            return body unless body.is_a?(String)

            parse_json_or_text(body.dup.force_encoding(Encoding::UTF_8))
          end

          def stringify_body(body)
            body.is_a?(String) ? body.dup.force_encoding(Encoding::UTF_8) : JSON.generate(body)
          end

          def parse_json_or_text(text)
            JSON.parse(text, symbolize_names: true)
          rescue JSON::ParserError
            text
          end

          def handle_raw_response(method, path, res)
            status = Support.fetch_key(res, :status).to_i
            raw_bytes = collect_raw_bytes(Support.fetch_key(res, :body))
            if status >= 400
              raise Support.api_error(method, path, status, raw_bytes.dup.force_encoding(Encoding::UTF_8))
            end

            raw_bytes
          end

          def collect_raw_bytes(body)
            return check_raw_size(body.b) if body.is_a?(String)
            return ''.b if body.nil?

            body.each_with_object(+''.b) { |chunk, out| check_raw_size(out << chunk.to_s.b) }
          end

          def check_raw_size(buf)
            HttpWire.check_limit!(buf.bytesize, MAX_RAW_RESPONSE)
            buf
          end
        end

        # Low-level HTTP/1.1 wire and injected-transport request execution.
        module TransportWire
          API_PREFIX = '/v1.44'
          MAX_RAW_RESPONSE = TransportResponse::MAX_RAW_RESPONSE

          module_function

          def invoke_transport(callable, req)
            params = callable.respond_to?(:parameters) ? callable.parameters : callable.method(:call).parameters
            return callable.call(**req) if params.any? { |type, _| %i[key keyreq keyrest].include?(type) }
            return callable.call(req) if Support.max_positional_args(callable) == 1

            Support.invoke_positional(callable, req[:method], req[:path], req[:body], req[:headers])
          end

          def wire_request(endpoint, req)
            sock = HttpWire.open_socket(endpoint, req[:timeout_ms])
            perform_wire_exchange(sock, req)
          rescue IO::TimeoutError, Errno::ETIMEDOUT
            prefix = req[:mode] == :raw ? 'Docker exec timeout' : 'Docker API timeout'
            raise "#{prefix}: #{req[:method]} #{req[:path]}"
          ensure
            sock&.close unless sock&.closed?
          end

          def perform_wire_exchange(sock, req)
            sock.write(HttpWire.format_request(req[:method], "#{API_PREFIX}#{req[:path]}", req[:headers], req[:body]))
            status, headers, rest = HttpWire.read_headers(sock)
            max_bytes = req[:mode] == :raw ? MAX_RAW_RESPONSE : nil
            data = HttpWire.read_body(sock, { method: req[:method], status:, headers:, rest:, max_bytes: })
            { status:, headers:, body: data }
          end

          def wire_download(endpoint, path, timeout_ms)
            sock = HttpWire.open_socket(endpoint, timeout_ms)
            sock.write(HttpWire.format_request('GET', "#{API_PREFIX}#{path}", {}, nil))
            status, headers, rest = HttpWire.read_headers(sock)
            raise_download_error!(sock, path, status, { headers:, rest: }) if status >= 400
            build_download_stream(sock, path, headers, rest)
          rescue IO::TimeoutError, Errno::ETIMEDOUT
            sock&.close unless sock&.closed?
            raise "Docker API timeout: GET #{path}"
          end

          def build_download_stream(sock, path, headers, rest)
            Enumerator.new do |yielder|
              HttpStream.stream_body(sock, headers, rest, yielder)
            rescue IO::TimeoutError, Errno::ETIMEDOUT
              raise "Docker API timeout: GET #{path}"
            end
          end

          def raise_download_error!(sock, path, status, meta)
            err_body = HttpWire.read_body(sock, { method: 'GET', status:, headers: meta[:headers], rest: meta[:rest] })
            sock.close
            raise Support.api_error('GET', path, status, err_body.force_encoding(Encoding::UTF_8))
          end

          def wire_upload(endpoint, path, archive, timeout_ms)
            sock = HttpWire.open_socket(endpoint, timeout_ms)
            headers = { 'Content-Type' => 'application/x-tar', 'Transfer-Encoding' => 'chunked' }
            sock.write(HttpWire.format_request('PUT', "#{API_PREFIX}#{path}", headers, nil))
            HttpStream.write_chunked_upload(sock, archive)
            check_upload_response!(sock, path)
          rescue IO::TimeoutError, Errno::ETIMEDOUT
            raise "Docker API timeout: PUT #{path}"
          ensure
            sock&.close unless sock&.closed?
          end

          def check_upload_response!(sock, path)
            status, headers, rest = HttpWire.read_headers(sock)
            body = HttpWire.read_body(sock, { method: 'PUT', status:, headers:, rest: })
            raise Support.api_error('PUT', path, status, body.force_encoding(Encoding::UTF_8)) if status >= 400
          end

          def wire_upgrade(endpoint, path, body, headers)
            sock = HttpWire.open_socket(endpoint, Transport::EXEC_TIMEOUT_MS)
            sock.write(HttpWire.format_request('POST', "#{API_PREFIX}#{path}", headers, body))
            status, _headers, head = HttpWire.read_headers(sock)
            unless status == 101
              sock.close
              raise "Expected 101 upgrade, got #{status}"
            end
            UpgradedSocket.new(sock, head)
          end
        end

        # Coordinates Docker Engine API requests, injectable test transports, and safety checks.
        class Transport
          API_PREFIX = TransportWire::API_PREFIX
          MAX_RAW_RESPONSE = TransportWire::MAX_RAW_RESPONSE
          DEFAULT_TIMEOUT_MS = 30_000
          EXEC_TIMEOUT_MS = 600_000
          TRANSFER_TIMEOUT_MS = 600_000

          def initialize(endpoint:, from_env:, env:, logger:, hooks: {})
            @endpoint = endpoint
            @from_env = from_env
            @env = env
            @logger = logger
            @safety_state = { checked: false, plain_tcp_warned: false }
            @hooks = hooks
          end

          def api(path, method = 'GET', body = nil, timeout_ms: DEFAULT_TIMEOUT_MS, headers: nil)
            check_safety!
            if @hooks[:request]
              return Support.invoke_request(@hooks[:request], path, method, body, { timeout_ms:, headers: })
            end

            req = { method:, path:, body: encode_json(body), headers: json_headers(body, headers),
                    timeout_ms: timeout_ms || DEFAULT_TIMEOUT_MS, mode: :json }
            TransportResponse.handle_json_response(method, path, dispatch(req))
          end

          def raw(path, method = 'GET', body = nil)
            check_safety!
            return Support.invoke_positional(@hooks[:raw_request], path, method, body) if @hooks[:raw_request]

            req = { method:, path:, body: encode_json(body), headers: json_headers(body, nil),
                    timeout_ms: EXEC_TIMEOUT_MS, mode: :raw }
            TransportResponse.handle_raw_response(method, path, dispatch(req))
          end

          def download(path, timeout_ms = TRANSFER_TIMEOUT_MS)
            check_safety!
            return Support.invoke_positional(@hooks[:download], path, timeout_ms) if @hooks[:download]
            return injected_download(path, timeout_ms) if @hooks[:transport]

            TransportWire.wire_download(@endpoint, path, timeout_ms || TRANSFER_TIMEOUT_MS)
          end

          def upload(path, archive, timeout_ms = TRANSFER_TIMEOUT_MS)
            check_safety!
            return Support.invoke_positional(@hooks[:upload], path, archive, timeout_ms) if @hooks[:upload]
            return injected_upload(path, archive, timeout_ms) if @hooks[:transport]

            TransportWire.wire_upload(@endpoint, path, archive, timeout_ms || TRANSFER_TIMEOUT_MS)
          end

          def exec_upgrade(exec_id, tty: false)
            check_safety!
            return Support.invoke_positional(@hooks[:exec_upgrade], exec_id, tty) if @hooks[:exec_upgrade]

            path = "/exec/#{exec_id}/start"
            body = JSON.generate({ Detach: false, Tty: tty })
            headers = { 'Content-Type' => 'application/json', 'Connection' => 'Upgrade', 'Upgrade' => 'tcp' }
            return injected_upgrade(path, body, headers) if @hooks[:transport]

            TransportWire.wire_upgrade(@endpoint, path, body, headers)
          end

          private

          def check_safety!
            Safety.ensure_endpoint_safety!(endpoint: @endpoint, from_env: @from_env, env: @env,
                                           state: @safety_state, logger: @logger)
          end

          def encode_json(body) = body.nil? ? nil : JSON.generate(body)

          def json_headers(body, extra)
            base = body.nil? ? {} : { 'Content-Type' => 'application/json' }
            extra ? base.merge(extra) : base
          end

          def dispatch(req)
            return TransportWire.wire_request(@endpoint, req) unless @hooks[:transport]

            TransportWire.invoke_transport(@hooks[:transport], {
                                             method: req[:method], path: "#{API_PREFIX}#{req[:path]}",
                                             headers: req[:headers], body: req[:body],
                                             timeoutMs: req[:timeout_ms], endpoint: @endpoint, mode: req[:mode]
                                           })
          end

          def injected_download(path, timeout_ms)
            res = call_transport('GET', path, {}, nil, { timeout_ms:, mode: :download })
            status = Support.fetch_key(res, :status).to_i
            body = Support.fetch_key(res, :body)
            raise Support.api_error('GET', path, status, body) if status >= 400

            body.is_a?(Enumerator) ? body : Enumerator.new { |y| y << body.to_s.b unless body.to_s.empty? }
          end

          def injected_upload(path, archive, timeout_ms)
            res = call_transport('PUT', path, { 'Content-Type' => 'application/x-tar' }, archive,
                                 { timeout_ms:, mode: :upload })
            status = Support.fetch_key(res, :status).to_i
            raise Support.api_error('PUT', path, status, Support.fetch_key(res, :body)) if status >= 400
          end

          def injected_upgrade(path, body, headers)
            res = call_transport('POST', path, headers, body, { timeout_ms: EXEC_TIMEOUT_MS, mode: :upgrade })
            return res unless res.is_a?(Hash)

            status = Support.fetch_key(res, :status)
            raise "Expected 101 upgrade, got #{status}" if status && status != 101

            Support.fetch_key(res, :socket)
          end

          def call_transport(method, path, headers, body, opts)
            TransportWire.invoke_transport(@hooks[:transport], {
                                             method:, path: "#{API_PREFIX}#{path}", headers:, body:,
                                             timeoutMs: opts[:timeout_ms], endpoint: @endpoint, mode: opts[:mode]
                                           })
          end
        end
      end
    end
  end
end
