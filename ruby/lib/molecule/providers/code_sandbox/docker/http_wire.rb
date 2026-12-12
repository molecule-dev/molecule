# frozen_string_literal: true

require 'json'
require 'socket'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Thin wrapper over a hijacked HTTP 101 socket that replays buffered head bytes first.
        class UpgradedSocket
          def initialize(socket, head = ''.b)
            @socket = socket
            @head = head.to_s.b
            @closed = false
          end

          def timeout=(seconds)
            @socket.timeout = seconds if @socket.respond_to?(:timeout=)
          end

          def apply_timeout(milliseconds)
            self.timeout = milliseconds / 1000.0
          end

          alias set_timeout apply_timeout

          def readpartial(size = 16_384)
            return drain_head(size) unless @head.empty?

            @socket.readpartial(size)
          end

          def write(data)
            @socket.write(data) unless closed?
          end

          def close
            return if @closed

            @closed = true
            @socket.close unless @socket.closed?
          rescue IOError
            nil
          end

          def closed?
            @closed || @socket.closed?
          end

          alias destroy close
          alias destroyed? closed?

          private

          def drain_head(size)
            chunk = @head.byteslice(0, size)
            @head = @head.byteslice(chunk.bytesize, @head.bytesize - chunk.bytesize)
            chunk
          end
        end

        # HTTP/1.1 connection opening, request framing, and buffered response reading.
        module HttpWire
          READ_CHUNK = 16_384

          module_function

          def open_socket(endpoint, timeout_ms)
            timeout_s = timeout_ms ? timeout_ms / 1000.0 : 30.0
            sock = if endpoint[:socketPath]
                     UNIXSocket.new(endpoint[:socketPath])
                   else
                     Socket.tcp(endpoint[:host], endpoint[:port], connect_timeout: timeout_s)
                   end
            sock.timeout = timeout_s if sock.respond_to?(:timeout=)
            sock
          end

          def format_request(method, full_path, headers, payload)
            lines = ["#{method} #{full_path} HTTP/1.1", 'Host: docker']
            all = { 'Connection' => 'close' }.merge(headers || {})
            all['Content-Length'] = payload.bytesize.to_s if payload && !all.key?('Transfer-Encoding')
            all.each { |k, v| lines << "#{k}: #{v}" }
            "#{lines.join("\r\n")}\r\n\r\n#{payload}"
          end

          def read_headers(sock)
            buf = +''.b
            buf << sock.readpartial(READ_CHUNK) until (idx = buf.index("\r\n\r\n"))
            head = buf.byteslice(0, idx)
            rest = buf.byteslice(idx + 4, buf.bytesize - idx - 4)
            [parse_status(head), parse_headers(head), rest]
          end

          def parse_status(head) = head.lines.first.to_s.split[1].to_i

          def parse_headers(head)
            head.lines.drop(1).each_with_object({}) do |line, out|
              k, v = line.split(':', 2)
              out[k.strip.downcase] = v.to_s.strip if k && v
            end
          end

          def read_body(sock, meta)
            status, headers, rest, max_bytes = meta.values_at(:status, :headers, :rest, :max_bytes)
            return ''.b if [204, 304].include?(status) || meta[:method] == 'HEAD'
            return read_chunked(sock, rest, max_bytes:) if chunked?(headers)

            length = headers['content-length']&.to_i
            length ? read_exact(sock, rest, length, max_bytes:) : read_eof(sock, rest, max_bytes:)
          end

          def chunked?(headers) = headers['transfer-encoding'].to_s.downcase.include?('chunked')

          def read_exact(sock, rest, length, max_bytes: nil)
            check_limit!(length, max_bytes)
            buf = rest.byteslice(0, length)
            while buf.bytesize < length
              buf << sock.readpartial([length - buf.bytesize, READ_CHUNK].min)
              check_limit!(buf.bytesize, max_bytes)
            end
            buf
          end

          def read_eof(sock, rest, max_bytes: nil)
            buf = +rest.b
            check_limit!(buf.bytesize, max_bytes)
            loop do
              buf << sock.readpartial(READ_CHUNK)
              check_limit!(buf.bytesize, max_bytes)
            end
          rescue EOFError
            buf
          end

          def read_chunked(sock, rest, max_bytes: nil)
            out = +''.b
            buf = +rest.b
            loop do
              size, buf = next_chunk_size(sock, buf)
              break if size.zero?

              data, buf = take_bytes(sock, buf, size + 2)
              out << data.byteslice(0, size)
              check_limit!(out.bytesize, max_bytes)
            end
            out
          end

          def next_chunk_size(sock, buf)
            buf << sock.readpartial(READ_CHUNK) until (idx = buf.index("\r\n"))
            size = buf.byteslice(0, idx).split(';', 2).first.to_i(16)
            [size, buf.byteslice(idx + 2, buf.bytesize - idx - 2)]
          end

          def take_bytes(sock, buf, count)
            buf << sock.readpartial(READ_CHUNK) while buf.bytesize < count
            [buf.byteslice(0, count), buf.byteslice(count, buf.bytesize - count)]
          end

          def check_limit!(size, max_bytes)
            return unless max_bytes && size > max_bytes

            raise "Docker exec output exceeded #{max_bytes / (1024 * 1024)}MB limit"
          end
        end

        # Streaming HTTP/1.1 download and chunked upload helpers for bulk archive transfer.
        module HttpStream
          module_function

          def stream_body(sock, headers, rest, yielder)
            return stream_chunked(sock, rest, yielder) if HttpWire.chunked?(headers)

            length = headers['content-length']&.to_i
            length ? stream_exact(sock, rest, length, yielder) : stream_eof(sock, rest, yielder)
          ensure
            sock.close unless sock.closed?
          end

          def stream_chunked(sock, rest, yielder)
            buf = +rest.b
            loop do
              size, buf = HttpWire.next_chunk_size(sock, buf)
              break if size.zero?

              data, buf = HttpWire.take_bytes(sock, buf, size + 2)
              yielder << data.byteslice(0, size)
            end
          end

          def stream_exact(sock, rest, length, yielder)
            sent = emit_prefix(rest, length, yielder)
            while sent < length
              chunk = sock.readpartial([length - sent, HttpWire::READ_CHUNK].min)
              yielder << chunk
              sent += chunk.bytesize
            end
          end

          def emit_prefix(rest, length, yielder)
            return 0 if rest.empty?

            piece = rest.byteslice(0, length)
            yielder << piece
            piece.bytesize
          end

          def stream_eof(sock, rest, yielder)
            yielder << rest unless rest.empty?
            loop { yielder << sock.readpartial(HttpWire::READ_CHUNK) }
          rescue EOFError
            nil
          end

          def write_chunked_upload(sock, archive)
            each_archive_chunk(archive) do |chunk|
              bytes = chunk.to_s.b
              next if bytes.empty?

              sock.write("#{bytes.bytesize.to_s(16)}\r\n#{bytes}\r\n")
            end
            sock.write("0\r\n\r\n")
          end

          def each_archive_chunk(archive, &block)
            return block.call(archive) if archive.is_a?(String)
            return read_io_chunks(archive, &block) if archive.respond_to?(:read)

            archive.each(&block)
          end

          def read_io_chunks(io_stream)
            while (chunk = io_stream.read(HttpWire::READ_CHUNK))
              yield chunk
            end
          end
        end
      end
    end
  end
end
