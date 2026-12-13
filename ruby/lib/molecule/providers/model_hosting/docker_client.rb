# frozen_string_literal: true

require 'json'
require 'socket'

module Molecule
  module Providers
    module ModelHosting
      # Docker Engine API transport over Unix sockets or an injectable callable.
      module DockerApi
        # Error carrying the HTTP status returned by the Docker Engine API.
        class DockerApiError < StandardError
          attr_reader :status

          def initialize(message, status)
            super(message)
            @status = status
          end
        end

        module_function

        def socket_transport(socket_path, api_version)
          lambda do |method, path, body = nil|
            payload = body.nil? ? nil : JSON.generate(body)
            UNIXSocket.open(socket_path) do |sock|
              sock.write(format_http(method, "/#{api_version}#{path}", payload))
              parse_http(sock.read)
            end
          end
        end

        def format_http(method, path, payload)
          headers = ["#{method} #{path} HTTP/1.1", 'Host: docker', 'Connection: close']
          if payload
            headers << 'Content-Type: application/json'
            headers << "Content-Length: #{payload.bytesize}"
          end
          "#{headers.join("\r\n")}\r\n\r\n#{payload}"
        end

        def parse_http(raw)
          head, body = raw.to_s.split("\r\n\r\n", 2)
          status = head.to_s.lines.first.to_s.split[1].to_i
          { status:, body: decode_body(head.to_s, body.to_s) }
        end

        def decode_body(head, body)
          return body unless head.match?(/transfer-encoding:\s*chunked/i)

          unchunk(body)
        end

        def unchunk(body)
          out = +''
          rest = body
          while (idx = rest.index("\r\n"))
            size = rest[0...idx].to_i(16)
            break if size.zero?

            out << rest[(idx + 2), size].to_s
            rest = rest[(idx + 2 + size + 2)..].to_s
          end
          out
        end

        def docker_call(transport, method, path, body = nil, format: nil)
          res = transport.call(method, path, body)
          return nil if res[:status] == 404
          raise error_for(method, path, res) if res[:status] >= 400
          return nil if res[:body].to_s.empty?
          return res[:body] if format == :text

          parse_or_raw(res[:body])
        end

        def error_for(method, path, res)
          message = error_message(res[:body].to_s)
          DockerApiError.new("Docker #{method} #{path} failed (#{res[:status]}): #{message}", res[:status])
        end

        def error_message(body)
          parsed = JSON.parse(body)
          (parsed.is_a?(Hash) && parsed['message']) || body[0, 300]
        rescue JSON::ParserError
          body[0, 300]
        end

        def parse_or_raw(body)
          JSON.parse(body, symbolize_names: true)
        rescue JSON::ParserError
          body
        end
      end
    end
  end
end
