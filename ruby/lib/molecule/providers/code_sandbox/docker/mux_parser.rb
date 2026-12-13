# frozen_string_literal: true

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Parses Docker's 8-byte multiplexed binary stream into stdout and stderr.
        class MuxParser
          MAX_MUX_FRAME_SIZE = 50 * 1024 * 1024
          MAX_PENDING_BYTES = 1024 * 1024

          def self.demux(raw_bytes)
            buf = raw_bytes.to_s.b
            streams = { out: +''.b, err: +''.b }
            offset = 0
            offset = consume_frame(buf, offset, streams) while offset + 8 <= buf.bytesize
            [streams[:out].force_encoding(Encoding::UTF_8), streams[:err].force_encoding(Encoding::UTF_8)]
          end

          def self.consume_frame(buf, offset, streams)
            stream_type = buf.getbyte(offset)
            size = buf.byteslice(offset + 4, 4).unpack1('N')
            start_pos = offset + 8
            end_pos = [start_pos + size, buf.bytesize].min
            target = stream_type == 2 ? streams[:err] : streams[:out]
            target << buf.byteslice(start_pos, end_pos - start_pos)
            end_pos
          end

          def initialize
            @buffer = +''.b
            @stdout_cb = nil
            @stderr_cb = nil
            @pending_stdout = []
            @pending_stderr = []
          end

          def on_stdout(callback = nil, &block)
            @stdout_cb = callback || block
            flush_pending(@pending_stdout, @stdout_cb)
          end

          def on_stderr(callback = nil, &block)
            @stderr_cb = callback || block
            flush_pending(@pending_stderr, @stderr_cb)
          end

          def clear
            @buffer = +''.b
          end

          def feed(chunk)
            @buffer << chunk.to_s.b
            drain_frames
          end

          private

          def drain_frames
            while @buffer.bytesize >= 8
              stream_type = @buffer.getbyte(0)
              frame_size = @buffer.byteslice(4, 4).unpack1('N')
              validate_frame_size!(frame_size)
              break if @buffer.bytesize < 8 + frame_size

              dispatch_frame(stream_type, extract_payload(frame_size))
            end
          end

          def validate_frame_size!(frame_size)
            return unless frame_size > MAX_MUX_FRAME_SIZE

            @buffer = +''.b
            raise "Docker stream frame size #{frame_size} exceeds #{MAX_MUX_FRAME_SIZE} byte limit"
          end

          def extract_payload(frame_size)
            payload = @buffer.byteslice(8, frame_size).force_encoding(Encoding::UTF_8)
            @buffer = @buffer.byteslice(8 + frame_size, @buffer.bytesize - 8 - frame_size)
            payload
          end

          def dispatch_frame(stream_type, payload)
            emit_or_buffer(payload, @stdout_cb, @pending_stdout) if stream_type == 1
            emit_or_buffer(payload, @stderr_cb, @pending_stderr) if stream_type == 2
          end

          def emit_or_buffer(payload, callback, queue)
            return callback.call(payload) if callback

            queue << payload if queue.sum(&:bytesize) + payload.bytesize <= MAX_PENDING_BYTES
          end

          def flush_pending(queue, callback)
            return unless callback

            callback.call(queue.shift) until queue.empty?
          end
        end
      end
    end
  end
end
