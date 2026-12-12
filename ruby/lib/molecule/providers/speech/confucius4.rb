# frozen_string_literal: true

require 'json'
require 'securerandom'
require_relative 'audio8'

module Molecule
  module Providers
    module Speech
      # Error raised when a Confucius4 stream fails during buffer transcribe.
      class Confucius4SpeechError < StandardError
        attr_reader :status

        def initialize(message, status = 0)
          @status = status
          super(message)
        end
      end

      # Confucius4-R2T2 append-only streaming speech-to-text helpers and defaults.
      module Confucius4Support
        DEFAULT_WS_URL = 'ws://127.0.0.1:8272/asr_stream_api_v1'
        EOS_FRAME = 'YOUDAO_ONETIME_ASR_STREAM_EOS'
        MAX_SYSTEM_PROMPT_CHARS = 4000
        CLOSE_BAD_SECRET_KEY = 4401
        DEFAULT_FINAL_TIMEOUT_MS = 30_000
        BLOCK_BYTES = (Pcm::TARGET_SAMPLE_RATE * 160 * 2) / 1000

        module_function

        def non_empty(value) = value.is_a?(String) && !value.empty? ? value : nil

        def validate_prompt(prompt)
          return if prompt.nil?

          length = prompt.encode('UTF-16LE').bytesize / 2
          return unless length > MAX_SYSTEM_PROMPT_CHARS

          raise "Confucius4 system_prompt is #{length} characters; " \
                "the server accepts at most #{MAX_SYSTEM_PROMPT_CHARS}"
        end

        def build_header(config, params, secret_key, prompt)
          header = { channels: 1, sample_rate: Pcm::TARGET_SAMPLE_RATE, requestId: SecureRandom.uuid,
                     language: params.fetch(:language) { config.fetch(:defaultLanguage, 'zhen') },
                     use_vad: config.fetch(:useVad, false), secret_key:, mode: config.fetch(:mode, 'slow') }
          header[:smooth] = config[:smooth] unless config[:smooth].nil?
          header[:system_prompt] = prompt unless prompt.to_s.empty?
          header
        end
      end

      # Realtime socket handlers and audio pump for Confucius4-R2T2.
      module Confucius4Streaming
        private

        def socket_handlers(session, state, socket_ref)
          { on_open: -> { session.mark_ready },
            on_message: ->(data) { handle_message(data, session, state, socket_ref.first) },
            on_close: ->(code, reason = '') { handle_close(code, reason, session, state) },
            on_error: ->(message) { handle_error(message, session) } }
        end

        def handle_message(data, session, state, socket)
          message = Realtime.parse_frame(data)
          return unless message
          return fail_server(session, socket) if message[:status] == 'error'

          handle_payload(message[:msg], session, state)
        end

        def fail_server(session, socket)
          session.fail('Confucius4 server returned an error')
          socket&.close(1000)
        end

        def handle_payload(payload, session, state)
          return unless payload.is_a?(Hash)

          append_delta(payload[:text], session, state)
          return unless payload[:reset] == true

          settle_segment(session, state)
          session.push({ type: 'turn-end' })
        end

        def append_delta(text, session, state)
          return unless text.is_a?(String) && !text.empty?

          state[:segment] << text
          session.push({ type: 'delta', text: })
        end

        def settle_segment(session, state)
          return if state[:segment].empty?

          session.push({ type: 'final', text: state[:segment].dup })
          state[:segment].clear
        end

        def handle_close(code, reason, session, state)
          state[:code_ref][0] = code if state[:code_ref]
          session.reject_ready("connection closed (#{code})")
          return if session.stopped?

          finish_close(code, reason, session, state)
        end

        def finish_close(code, reason, session, state)
          if code == 1000
            settle_segment(session, state)
            session.finish
          elsif code == Confucius4Support::CLOSE_BAD_SECRET_KEY
            session.fail('Confucius4 rejected the secret key (close 4401) — check CONFUCIUS4_SECRET_KEY')
          else
            suffix = reason.to_s.empty? ? '' : ": #{reason}"
            session.fail("Confucius4 connection closed (#{code}#{suffix})")
          end
        end

        def handle_error(message, session)
          session.reject_ready(message)
          session.fail("Confucius4 connection failed: #{message}")
        end

        def pump_audio(audio, opts, session, socket)
          status, = session.wait_ready
          return unless status == :ok

          socket.send(JSON.generate(opts[:header]))
          stream_blocks(audio, opts, session, socket)
          finish_pump(opts, session, socket)
        rescue StandardError => e
          session.fail("Confucius4 stream failed: #{e.message}")
          socket.close(1000)
        end

        def stream_blocks(audio, opts, session, socket)
          PcmBlocks.to_target_blocks(audio, opts[:sample_rate], Confucius4Support::BLOCK_BYTES) do |block|
            break if session.stopped? || session.aborted?

            socket.send(block)
          end
        end

        def finish_pump(opts, session, socket)
          return if session.stopped? || session.aborted?

          socket.send(Confucius4Support::EOS_FRAME)
          return if session.wait_for_end(opts[:timeout_ms])

          session.fail("Confucius4 did not close the stream within #{opts[:timeout_ms]} ms of end-of-stream")
          socket.close(1000)
        end
      end

      # Confucius4-R2T2 append-only streaming speech-to-text provider.
      class Confucius4
        include Confucius4Streaming

        def initialize(**config)
          @config = config
        end

        def name = 'confucius4'
        def streaming_append_only? = true

        def transcribe(params)
          pcm = Pcm.wav_to_target_pcm(params.fetch(:audio))
          text = +''
          code_ref = [0]
          stream_events([pcm], params.slice(:language, :prompt), code_ref) do |event|
            text << event[:text] if event[:type] == 'final'
            raise Confucius4SpeechError.new(event[:message], code_ref.first) if event[:type] == 'error'
          end
          { text: }
        end

        def transcribe_stream(audio, params = {}, &)
          return enum_for(__method__, audio, params) unless block_given?

          stream_events(audio, params, nil, &)
        end

        private

        def stream_events(audio, params, code_ref, &)
          opts = resolve_options(params)
          session = RealtimeSession.new(signal: params[:signal])
          run_stream(audio, opts, session, { segment: +'', code_ref: }, &)
        end

        def resolve_options(params)
          prompt = resolve_prompt(params)
          Confucius4Support.validate_prompt(prompt)
          secret = Confucius4Support.non_empty(@config[:secretKey]) ||
                   Confucius4Support.non_empty(ENV.fetch('CONFUCIUS4_SECRET_KEY', nil))
          raise 'Confucius4 requires CONFUCIUS4_SECRET_KEY' unless secret

          build_options(params, secret, prompt)
        end

        def resolve_prompt(params)
          return params[:prompt] unless params[:prompt].nil?
          return @config[:systemPrompt] unless @config[:systemPrompt].nil?

          ENV.fetch('CONFUCIUS4_SYSTEM_PROMPT', nil)
        end

        def build_options(params, secret, prompt)
          url = Confucius4Support.non_empty(@config[:wsUrl]) ||
                Confucius4Support.non_empty(ENV.fetch('CONFUCIUS4_WS_URL', nil)) || Confucius4Support::DEFAULT_WS_URL
          { url:, sample_rate: params[:sampleRate] || Pcm::TARGET_SAMPLE_RATE,
            timeout_ms: @config.fetch(:finalTimeoutMs, Confucius4Support::DEFAULT_FINAL_TIMEOUT_MS),
            header: Confucius4Support.build_header(@config, params, secret, prompt) }
        end

        def run_stream(audio, opts, session, state, &)
          socket_ref = []
          factory = @config[:socketFactory] || Realtime.method(:open_default)
          socket = factory.call(opts[:url], {}, socket_handlers(session, state, socket_ref))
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
