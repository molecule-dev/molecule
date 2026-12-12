# frozen_string_literal: true

require 'base64'
require 'json'

module Molecule
  module Providers
    module Speech
      # PCM16 / WAV decoding, encoding and linear resampling for self-hosted speech servers.
      module Pcm
        TARGET_SAMPLE_RATE = 16_000
        NOT_WAV = 'Audio is not a WAV file. This speech server accepts 16-bit PCM WAV only — ' \
                  'convert m4a/webm/mp3 to WAV (e.g. with ffmpeg) before transcribing.'

        module_function

        def wav?(bytes)
          raw = to_binary(bytes)
          raw.bytesize >= 12 && raw.byteslice(0, 4) == 'RIFF' && raw.byteslice(8, 4) == 'WAVE'
        end

        def to_binary(bytes) = bytes.is_a?(Array) ? bytes.pack('C*') : bytes.to_s.b
        def js_round(value) = (value + 0.5).floor
        def clamp_i16(value) = [value].pack('s<').unpack1('s<')
        def samples_to_bytes(samples) = samples.pack('s<*')

        def decode_wav(bytes)
          raw = to_binary(bytes)
          raise NOT_WAV unless wav?(raw)

          info = scan_chunks(raw)
          validate_wav(info)
          { sample_rate: info[:rate], channels: info[:channels], samples: mix_down(info[:data], info[:channels]) }
        end

        def scan_chunks(raw)
          info = { format: 0, channels: 0, rate: 0, bits: 0, data: nil }
          offset = 12
          while offset + 8 <= raw.bytesize
            id = raw.byteslice(offset, 4)
            size = raw.byteslice(offset + 4, 4).unpack1('V')
            body = offset + 8
            read_chunk(raw, id, size, body, info)
            offset = body + size + (size % 2)
          end
          info
        end

        def read_chunk(raw, id, size, body, info)
          if id == 'fmt '
            info[:format], info[:channels], info[:rate] = raw.byteslice(body, 8).unpack('vvV')
            info[:bits] = raw.byteslice(body + 14, 2).unpack1('v')
          elsif id == 'data'
            info[:data] = raw.byteslice(body, [size, raw.bytesize - body].min)
          end
        end

        def validate_wav(info)
          return if [1, 0xfffe].include?(info[:format]) && info[:bits] == 16 && info[:channels] >= 1 && info[:data]

          raise "Unsupported WAV encoding (format #{info[:format]}, #{info[:bits]}-bit, " \
                "#{info[:channels]} channel(s)). Only 16-bit PCM WAV is supported."
        end

        def mix_down(data, channels)
          ints = data.byteslice(0, data.bytesize - (data.bytesize % (2 * channels))).unpack('s<*')
          return ints if channels == 1

          ints.each_slice(channels).map { |frame| clamp_i16(js_round(frame.sum.to_f / channels)) }
        end

        def resample(samples, from_rate, to_rate)
          resampler = Pcm16Resampler.new(from_rate, to_rate)
          resampler.push_samples(samples) + resampler.flush_samples
        end

        def encode_wav(samples, sample_rate)
          pcm = samples_to_bytes(samples)
          ['RIFF', 36 + pcm.bytesize, 'WAVE', 'fmt ', 16, 1, 1, sample_rate,
           sample_rate * 2, 2, 16, 'data', pcm.bytesize].pack('a4Va4a4VvvVVvva4V') + pcm
        end

        def to_target_wav(bytes)
          decoded = decode_wav(bytes)
          encode_wav(resample(decoded[:samples], decoded[:sample_rate], TARGET_SAMPLE_RATE), TARGET_SAMPLE_RATE)
        end

        def wav_to_target_pcm(bytes)
          decoded = decode_wav(bytes)
          samples_to_bytes(resample(decoded[:samples], decoded[:sample_rate], TARGET_SAMPLE_RATE))
        end
      end

      # Re-chunks PCM16 audio streams into fixed-size 16 kHz blocks.
      module PcmBlocks
        module_function

        def to_target_blocks(audio, sample_rate, block_bytes, &block)
          return enum_for(__method__, audio, sample_rate, block_bytes) unless block_given?

          resampler = Pcm16Resampler.new(sample_rate, Pcm::TARGET_SAMPLE_RATE)
          pending = +''.b
          audio.each { |chunk| emit_blocks(pending, convert(chunk, sample_rate, resampler), block_bytes, &block) }
          pending << resampler.flush unless sample_rate == Pcm::TARGET_SAMPLE_RATE
          emit_tail(pending, block_bytes, &block)
        end

        def convert(chunk, sample_rate, resampler)
          raw = Pcm.to_binary(chunk)
          sample_rate == Pcm::TARGET_SAMPLE_RATE ? raw : resampler.push(raw)
        end

        def emit_blocks(pending, bytes, block_bytes)
          pending << bytes unless bytes.empty?
          while pending.bytesize >= block_bytes
            yield pending.byteslice(0, block_bytes)
            pending.replace(pending.byteslice(block_bytes..) || ''.b)
          end
        end

        def emit_tail(pending, block_bytes, &)
          emit_blocks(pending, ''.b, block_bytes, &)
          usable = pending.bytesize - (pending.bytesize % 2)
          yield pending.byteslice(0, usable) if usable.positive?
        end
      end

      # Streaming PCM16 little-endian linear resampler carrying odd bytes and fractional position.
      class Pcm16Resampler
        def initialize(from_rate, to_rate)
          raise "Invalid sample rate: #{from_rate} → #{to_rate}" unless valid_rate?(from_rate) && valid_rate?(to_rate)

          @from_rate = from_rate
          @to_rate = to_rate
          @step = from_rate.to_f / to_rate
          @tail = []
          @position = 0.0
          @carry = nil
        end

        def push(chunk) = Pcm.samples_to_bytes(push_samples(decode(Pcm.to_binary(chunk))))
        def flush = Pcm.samples_to_bytes(flush_samples)

        def push_samples(samples)
          return samples if @from_rate == @to_rate

          buffer = @tail + samples
          out = interpolate(buffer)
          drop = @position.floor.clamp(0, [buffer.length - 1, 0].max)
          @tail = buffer[drop..] || []
          @position -= drop
          out
        end

        def flush_samples
          return [] if @from_rate == @to_rate

          out = drain_tail
          @tail = []
          @position = 0.0
          out
        end

        private

        def valid_rate?(rate) = rate.is_a?(Numeric) && rate.finite? && rate.positive?

        def interpolate(buffer)
          out = []
          while (index = @position.floor) + 1 < buffer.length
            fraction = @position - index
            value = (buffer[index] * (1 - fraction)) + (buffer[index + 1] * fraction)
            out << Pcm.clamp_i16(Pcm.js_round(value))
            @position += @step
          end
          out
        end

        def drain_tail
          out = []
          while !@tail.empty? && @position <= @tail.length - 1
            out << @tail[@position.floor]
            @position += @step
          end
          out
        end

        def decode(chunk)
          bytes = @carry ? @carry + chunk : chunk
          @carry = nil
          if bytes.bytesize.odd?
            @carry = bytes.byteslice(-1, 1)
            bytes = bytes.byteslice(0, bytes.bytesize - 1)
          end
          bytes.unpack('s<*')
        end
      end

      # Shared WebSocket framing helpers for realtime speech providers.
      module Realtime
        END_MARK = Object.new.freeze

        module_function

        def to_websocket_url(base_url) = base_url.sub(%r{\Ahttp(s?)://}i, 'ws\1://')

        def parse_frame(data)
          return nil unless data.is_a?(String)

          parsed = JSON.parse(data, symbolize_names: true)
          parsed.is_a?(Hash) ? parsed : nil
        rescue JSON::ParserError
          nil
        end

        def open_default(_url, _headers, _handlers)
          raise 'No global WebSocket in this runtime (Node 22+ has one). ' \
                'Pass createProvider({ socketFactory }) instead.'
        end
      end

      # Coordinates pump thread, socket callbacks, timeout watchdog and abort signal for one stream.
      class RealtimeSession
        def initialize(signal: nil)
          @mutex = Mutex.new
          @done_cv = ConditionVariable.new
          @ready_queue = Thread::Queue.new
          @events = Thread::Queue.new
          @ended = @stopped = @ready_settled = false
          @signal = signal
        end

        def stopped? = @mutex.synchronize { @stopped || @ended }
        def aborted? = @signal.respond_to?(:aborted?) && @signal.aborted?
        def mark_ready = settle_ready([:ok, nil])
        def reject_ready(message) = settle_ready([:err, message])
        def wait_ready(timeout_ms = nil) = timeout_ms ? wait_ready_timed(timeout_ms) : @ready_queue.pop

        def push(event)
          @mutex.synchronize { @events << event unless @ended }
        end

        def fail(message)
          @mutex.synchronize do
            return if @ended

            @ended = true
            @events << { type: 'error', message: } << Realtime::END_MARK
            @done_cv.broadcast
          end
        end

        def finish
          @mutex.synchronize do
            return if @ended

            @ended = true
            @events << Realtime::END_MARK
            @done_cv.broadcast
          end
        end

        def stop
          @mutex.synchronize do
            @stopped = true
            @done_cv.broadcast
            return if @ended

            @ended = true
            @events << Realtime::END_MARK
          end
        end

        def wait_for_end(timeout_ms)
          deadline = mono_now + (timeout_ms / 1000.0)
          @mutex.synchronize { wait_until_done?(deadline) }
        end

        def each_event
          loop do
            event = @events.pop
            break if event == Realtime::END_MARK

            yield(event)
          end
        end

        private

        def mono_now = Process.clock_gettime(Process::CLOCK_MONOTONIC)

        def settle_ready(item)
          @mutex.synchronize do
            return if @ready_settled

            @ready_settled = true
            @ready_queue << item
          end
        end

        def wait_until_done?(deadline)
          until @ended || @stopped
            remaining = deadline - mono_now
            return false unless remaining.positive?

            @done_cv.wait(@mutex, remaining)
          end
          true
        end

        def wait_ready_timed(timeout_ms)
          deadline = mono_now + (timeout_ms / 1000.0)
          loop do
            return @ready_queue.pop(true)
          rescue ThreadError
            return [:timeout, nil] if mono_now >= deadline

            sleep(0.005)
          end
        end
      end

      # Error raised when an Audio8 realtime stream fails during buffer transcribe.
      class Audio8SpeechError < StandardError
        attr_reader :status, :code

        def initialize(message, status = 0, code = nil)
          @status = status
          @code = code
          super(message)
        end
      end

      # Audio8-ASR-Infinite speech-to-text validation and wire frame helpers.
      module Audio8Support
        DEFAULT_URL = 'ws://127.0.0.1:18191/v1/realtime'
        DEFAULT_DELAY_MS = 480
        DEFAULT_MODEL = 'audio8-asr-infinite'
        DEFAULT_FINAL_TIMEOUT_MS = 30_000
        AUDIO_CLOCKS_MS = [80, 120, 160].freeze

        module_function

        def non_empty(value) = value.is_a?(String) && !value.empty? ? value : nil

        def to_language(language, fallback)
          return fallback if language.nil? || language.empty?

          primary = language.downcase.split(/[-_]/).first
          return primary if %w[zh en].include?(primary)

          raise "Audio8-ASR-Infinite supports Chinese (zh) and English (en) only, got '#{language}'"
        end

        def assert_target_delay(delay_ms)
          return delay_ms if valid_delay?(delay_ms)

          raise 'Audio8 target delay must be 240–560 ms and a multiple of the audio clock ' \
                "(80/120/160), got #{delay_ms}"
        end

        def valid_delay?(delay_ms)
          delay_ms.is_a?(Integer) && delay_ms.between?(240, 560) &&
            AUDIO_CLOCKS_MS.any? { |clock| (delay_ms % clock).zero? }
        end

        def parse_delay(raw)
          return DEFAULT_DELAY_MS if raw.to_s.empty?

          num = Float(raw, exception: false)
          return Float::NAN unless num&.finite?

          (num % 1).zero? ? num.to_i : num
        end

        def error_message(event)
          return event[:message] if event[:message].is_a?(String)

          nested = event[:error]
          return nested[:message] if nested.is_a?(Hash) && nested[:message].is_a?(String)

          JSON.generate(event)
        end
      end

      # Realtime socket event handlers and pump loop for Audio8-ASR-Infinite.
      module Audio8Streaming
        private

        def socket_handlers(session, socket_ref)
          { on_open: -> { session.mark_ready },
            on_message: ->(data) { handle_message(data, session, socket_ref.first) },
            on_close: ->(code, reason = '') { handle_close(code, reason, session) },
            on_error: ->(message) { handle_error(message, session) } }
        end

        def handle_message(data, session, socket)
          event = Realtime.parse_frame(data)
          return unless event

          case event[:type]
          when 'transcription.delta'
            session.push({ type: 'partial', text: event[:delta] }) if Audio8Support.non_empty(event[:delta])
          when 'transcription.done' then finish_done(event, session, socket)
          when 'error' then fail_event(event, session, socket)
          end
        end

        def finish_done(event, session, socket)
          session.push({ type: 'final', text: event[:text].is_a?(String) ? event[:text] : '' })
          session.finish
          socket&.close(1000)
        end

        def fail_event(event, session, socket)
          session.fail("Audio8 realtime error: #{Audio8Support.error_message(event)}")
          socket&.close(1000)
        end

        def handle_close(code, reason, session)
          session.reject_ready("connection closed (#{code})")
          unless session.stopped?
            suffix = reason.to_s.empty? ? '' : ": #{reason}"
            session.fail("Audio8 realtime connection closed before transcription.done (#{code}#{suffix})")
          end
          session.finish
        end

        def handle_error(message, session)
          session.reject_ready(message)
          session.fail("Audio8 realtime connection failed: #{message}")
        end

        def pump_audio(audio, opts, session, socket)
          status, = session.wait_ready
          return unless status == :ok

          send_frames(audio, opts, session, socket)
          finish_pump(opts, session, socket)
        rescue StandardError => e
          session.fail("Audio8 stream failed: #{e.message}")
          socket.close(1000)
        end

        def send_frames(audio, opts, session, socket)
          socket.send(JSON.generate(type: 'session.update', model: opts[:model],
                                    language: opts[:language], target_delay_ms: opts[:delay]))
          socket.send(JSON.generate(type: 'input_audio_buffer.commit', final: false))
          PcmBlocks.to_target_blocks(audio, opts[:sample_rate], opts[:block_bytes]) do |block|
            break if session.stopped? || session.aborted?

            socket.send(JSON.generate(type: 'input_audio_buffer.append', audio: Base64.strict_encode64(block)))
          end
        end

        def finish_pump(opts, session, socket)
          return if session.stopped? || session.aborted?

          socket.send(JSON.generate(type: 'input_audio_buffer.commit', final: true))
          return if session.wait_for_end(opts[:timeout_ms])

          session.fail("Audio8 sent no transcription.done within #{opts[:timeout_ms]} ms")
          socket.close(1000)
        end
      end

      # Audio8-ASR-Infinite streaming speech-to-text provider for Chinese and English.
      class Audio8
        include Audio8Streaming

        def initialize(**config)
          @config = config
        end

        def name = 'audio8'
        def streaming_append_only? = false

        def transcribe(params)
          pcm = Pcm.wav_to_target_pcm(params.fetch(:audio))
          language = Audio8Support.to_language(params[:language], @config[:defaultLanguage] || 'en')
          stream_opts = { language:, model: params[:model] }.compact
          { text: collect_text(pcm, stream_opts), language: }
        end

        def transcribe_stream(audio, params = {}, &)
          return enum_for(__method__, audio, params) unless block_given?

          opts = resolve_stream_options(params)
          run_stream(audio, opts, RealtimeSession.new(signal: params[:signal]), &)
        end

        private

        def collect_text(pcm, opts)
          text = ''
          transcribe_stream([pcm], opts) do |event|
            text = event[:text] if event[:type] == 'final'
            raise Audio8SpeechError, event[:message] if event[:type] == 'error'
          end
          text
        end

        def resolve_stream_options(params)
          chunk_ms = @config.fetch(:chunkMs, 100)
          { language: Audio8Support.to_language(params[:language], @config[:defaultLanguage] || 'en'),
            delay: Audio8Support.assert_target_delay(resolve_delay),
            sample_rate: params[:sampleRate] || Pcm::TARGET_SAMPLE_RATE,
            block_bytes: [2, ((Pcm::TARGET_SAMPLE_RATE * chunk_ms) / 1000.0).floor * 2].max,
            url: resolve_url,
            timeout_ms: @config.fetch(:finalTimeoutMs, Audio8Support::DEFAULT_FINAL_TIMEOUT_MS),
            model: params[:model] || @config[:model] || Audio8Support::DEFAULT_MODEL }
        end

        def resolve_url
          Audio8Support.non_empty(@config[:realtimeUrl]) ||
            Audio8Support.non_empty(ENV.fetch('AUDIO8_REALTIME_URL', nil)) || Audio8Support::DEFAULT_URL
        end

        def resolve_delay
          return @config[:targetDelayMs] unless @config[:targetDelayMs].nil?

          Audio8Support.parse_delay(ENV.fetch('AUDIO8_TARGET_DELAY_MS', nil))
        end

        def run_stream(audio, opts, session, &)
          socket_ref = []
          factory = @config[:socketFactory] || Realtime.method(:open_default)
          socket = factory.call(opts[:url], {}, socket_handlers(session, socket_ref))
          socket_ref << socket
          pump = Thread.new { pump_audio(audio, opts, session, socket) }
          session.each_event(&)
        ensure
          session.stop
          socket&.close(1000)
          pump&.join
        end
      end
    end
  end
end
