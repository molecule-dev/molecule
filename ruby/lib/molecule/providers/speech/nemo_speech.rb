# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../media_service'
require_relative 'audio8'

module Molecule
  module Providers
    module Speech
      # Error raised when NeMo-Speech.cpp refuses or fails a request.
      class NemoSpeechError < StandardError
        attr_reader :status, :code

        def initialize(message, status, code = nil)
          @status = status
          @code = code
          super(message)
        end
      end

      # Speaker normalization and segment grouping for NeMo-Speech.cpp responses.
      module NemoSpeakers
        MAX_DIARIZATION_SPEAKERS = 8
        SPEAKER_RE = /\A(?:speaker[_\s-]?)?(\d+)\z/i

        module_function

        def label(raw)
          return "speaker_#{raw}" if raw.is_a?(Integer) && raw >= 0
          return nil unless raw.is_a?(String)

          normalize_string_label(raw.strip)
        end

        def normalize_string_label(trimmed)
          return nil if trimmed.empty?

          match = SPEAKER_RE.match(trimmed)
          match ? "speaker_#{match[1].to_i}" : trimmed
        end

        def map_words(words)
          return [] unless words.is_a?(Array)

          words.map { |raw| map_word(raw) }
        end

        def map_word(raw)
          { word: raw[:word].is_a?(String) ? raw[:word] : '',
            start: raw[:start].is_a?(Numeric) ? raw[:start] : 0,
            end: raw[:end].is_a?(Numeric) ? raw[:end] : 0,
            speaker: label(raw[:speaker]) }.compact
        end

        def segments_from_words(words)
          return nil unless words.any? { |word| word.key?(:speaker) }

          words.each_with_object([]) { |word, segments| append_word(segments, word) }
        end

        def append_word(segments, word)
          last = segments.last
          text = word[:word].strip
          if last && last[:speaker] == word[:speaker]
            last[:end] = word[:end]
            last[:text] = "#{last[:text]} #{text}"
          else
            segments << build_segment(segments.length, word, text)
          end
        end

        def build_segment(id, word, text)
          { id:, start: word[:start], end: word[:end], text:, speaker: word[:speaker] }.compact
        end

        def assert_max_speakers(max_speakers)
          return if max_speakers.nil?

          unless max_speakers.is_a?(Integer) && max_speakers >= 1
            raise "maxSpeakers must be a positive integer, got #{max_speakers}"
          end

          return unless max_speakers > MAX_DIARIZATION_SPEAKERS

          raise "maxSpeakers #{max_speakers} exceeds the diarizer's limit of #{MAX_DIARIZATION_SPEAKERS} speakers"
        end
      end

      # WebSocket message, close and error handlers for NeMo-Speech.cpp streaming.
      module NemoEvents
        EVENT_DELTA = 'conversation.item.input_audio_transcription.delta'
        EVENT_COMPLETED = 'conversation.item.input_audio_transcription.completed'

        private

        def nemo_handlers(session, state, socket_ref)
          { on_open: -> {},
            on_message: ->(data) { handle_nemo_message(data, session, state, socket_ref.first) },
            on_close: ->(code, reason = '') { handle_nemo_close(code, reason, session) },
            on_error: ->(message) { handle_nemo_error(message, session) } }
        end

        def handle_nemo_message(data, session, state, socket)
          event = Realtime.parse_frame(data)
          return unless event

          case event[:type]
          when 'session.created' then handle_session_created(session)
          when EVENT_DELTA then push_delta(event, session)
          when EVENT_COMPLETED then handle_completed(event, session, state, socket)
          else handle_error_event(event, session, socket)
          end
        end

        def handle_session_created(session)
          session.mark_ready
        end

        def push_delta(event, session)
          text = event[:delta].is_a?(String) ? event[:delta] : event[:text]
          session.push({ type: 'partial', text: }) if text.is_a?(String) && !text.empty?
        end

        def handle_completed(event, session, state, socket)
          text = completed_text(event)
          words = NemoSpeakers.map_words(event[:words])
          session.push({ type: 'final', text: }.merge(words.empty? ? {} : { words: }))
          return unless state[:committed]

          session.finish
          socket&.close(1000)
        end

        def completed_text(event)
          return event[:transcript] if event[:transcript].is_a?(String)

          event[:text].is_a?(String) ? event[:text] : ''
        end

        def handle_error_event(event, session, socket)
          return unless event[:type] == 'error' || !event[:error].nil?

          session.fail("NeMo-Speech realtime error: #{realtime_error_detail(event)}")
          socket&.close(1000)
        end

        def realtime_error_detail(event)
          nested = event[:error]
          return nested[:message] if nested.is_a?(Hash) && nested[:message].is_a?(String)

          JSON.generate(event)
        end

        def handle_nemo_close(code, reason, session)
          session.reject_ready("connection closed (#{code})")
          if !session.stopped? && code != 1000
            suffix = reason.to_s.empty? ? '' : ": #{reason}"
            session.fail("NeMo-Speech realtime connection closed (#{code}#{suffix})")
          end
          session.finish
        end

        def handle_nemo_error(message, session)
          session.reject_ready(message)
          session.fail("NeMo-Speech realtime connection failed: #{message}")
        end
      end

      # Realtime WebSocket streaming pump for NeMo-Speech.cpp.
      module NemoStreaming
        include NemoEvents

        STREAM_BLOCK_BYTES = (Pcm::TARGET_SAMPLE_RATE / 10) * 2

        private

        def run_nemo_stream(audio, params, &)
          opts = stream_options(resolve_config, params)
          session = RealtimeSession.new(signal: params[:signal])
          drive_stream(audio, opts, session, { committed: false }, &)
        end

        def stream_options(cfg, params)
          headers = cfg[:api_key] ? { 'Authorization' => "Bearer #{cfg[:api_key]}" } : {}
          { url: "#{Realtime.to_websocket_url(cfg[:base_url])}/v1/audio/transcriptions/realtime",
            headers:, sample_rate: params[:sampleRate] || Pcm::TARGET_SAMPLE_RATE,
            timeout_ms: @config.fetch(:finalTimeoutMs, NemoSpeech::DEFAULT_FINAL_TIMEOUT_MS) }
        end

        def drive_stream(audio, opts, session, state, &)
          socket_ref = []
          factory = @config[:socketFactory] || Realtime.method(:open_default)
          socket = factory.call(opts[:url], opts[:headers], nemo_handlers(session, state, socket_ref))
          socket_ref << socket
          pump = Thread.new { pump_nemo(audio, opts, session, state, socket) }
          session.each_event(&)
        ensure
          session.stop
          socket&.close(1000)
          pump&.join
        end

        def pump_nemo(audio, opts, session, state, socket)
          wait_for_session(opts[:timeout_ms], session)
          send_session_update(socket)
          send_nemo_blocks(audio, opts[:sample_rate], session, socket)
          commit_nemo(opts[:timeout_ms], session, state, socket)
        rescue StandardError => e
          session.fail("NeMo-Speech stream failed: #{e.message}")
          socket.close(1000)
        end

        def send_session_update(socket)
          return unless @config[:sessionUpdate]

          socket.send(JSON.generate(@config[:sessionUpdate].merge(type: 'session.update')))
        end

        def wait_for_session(timeout_ms, session)
          status, message = session.wait_ready(timeout_ms)
          raise "no session.created within #{timeout_ms} ms" if status == :timeout
          raise message if status == :err
        end

        def send_nemo_blocks(audio, sample_rate, session, socket)
          PcmBlocks.to_target_blocks(audio, sample_rate, STREAM_BLOCK_BYTES) do |block|
            break if session.stopped? || session.aborted?

            socket.send(block)
          end
        end

        def commit_nemo(timeout_ms, session, state, socket)
          return if session.stopped? || session.aborted?

          state[:committed] = true
          socket.send(JSON.generate(type: 'input_audio_buffer.commit'))
          return if session.wait_for_end(timeout_ms)

          session.fail("NeMo-Speech sent no completed transcription within #{timeout_ms} ms")
          socket.close(1000)
        end
      end

      # HTTP multipart form construction and error mapping for NeMo-Speech.cpp.
      module NemoHttp
        private

        def validate_transcribe(params, format)
          if params[:diarize] && format != 'verbose_json'
            raise "diarize requires responseFormat 'verbose_json' (got '#{format}') — " \
                  'the server only returns speakers there'
          end

          NemoSpeakers.assert_max_speakers(params[:maxSpeakers])
        end

        def transcribe_form(params, format)
          form = wav_form(params.fetch(:audio))
          model = params[:model].nil? ? @config[:defaultModel] : params[:model]
          add_optional_fields(form, model, format, params)
          form
        end

        def add_optional_fields(form, model, format, params)
          form.add('model', model) unless model.nil?
          form.add('response_format', format)
          form.add('language', params[:language]) unless params[:language].nil?
          form.add('diarization', 'true') if params[:diarize]
        end

        def wav_form(audio)
          form = Media::Form.new
          form.add('file', Pcm.to_target_wav(audio), filename: 'audio.wav', type: 'audio/wav')
          form
        end

        def post_form(cfg, path, form)
          response = exchange_form(cfg, path, form)
          return response.fetch(:data) if (200..299).cover?(response.fetch(:status))

          raise_http_error(response)
        end

        def exchange_form(cfg, path, form)
          headers = form_headers(cfg, form)
          Molecule::HTTP.post("#{cfg[:base_url]}#{path}", form.encode, headers:, responseType: 'text',
                                                                       timeout: cfg[:timeout_ms])
        rescue Molecule::HTTP::Error => e
          return e.response if e.response

          raise_unreachable!(cfg, e)
        rescue StandardError => e
          raise_unreachable!(cfg, e)
        end

        def form_headers(cfg, form)
          headers = { 'content-type' => form.content_type }
          headers['authorization'] = "Bearer #{cfg[:api_key]}" if cfg[:api_key]
          headers
        end

        def raise_unreachable!(cfg, error)
          raise NemoSpeechError.new("NeMo-Speech server unreachable at #{cfg[:base_url]}: #{error.message}", 0)
        end

        def raise_http_error(response)
          status = response.fetch(:status)
          message, code = parse_error_body(response[:data].to_s, status)
          raise NemoSpeechError.new("NeMo-Speech error: #{message}", status, code)
        end

        def parse_error_body(raw, status)
          parsed = JSON.parse(raw, symbolize_names: true)
          extract_error_fields(parsed, status)
        rescue JSON::ParserError
          [short_raw(raw, status), nil]
        end

        def extract_error_fields(parsed, status)
          err = parsed[:error] if parsed.is_a?(Hash)
          return ["HTTP #{status}", nil] unless err.is_a?(Hash)

          msg = err[:message].to_s.empty? ? "HTTP #{status}" : err[:message]
          [msg, err[:type]]
        end

        def short_raw(raw, status)
          !raw.empty? && raw.length < 200 ? raw : "HTTP #{status}"
        end
      end

      # Batch HTTP transcription, diarization and realtime streaming for NeMo-Speech.cpp.
      class NemoSpeech
        include NemoHttp
        include NemoStreaming

        DEFAULT_URL = 'http://127.0.0.1:8080'
        DEFAULT_TIMEOUT_MS = 300_000
        DEFAULT_FINAL_TIMEOUT_MS = 30_000

        def initialize(**config)
          @config = config
        end

        def name = 'nemo-speech'
        def streaming_append_only? = false

        def transcribe(params)
          format = params[:responseFormat] || 'verbose_json'
          validate_transcribe(params, format)
          data = post_form(resolve_config, '/v1/audio/transcriptions', transcribe_form(params, format))
          return { text: data } if %w[text srt vtt].include?(format)

          parse_transcript(JSON.parse(data, symbolize_names: true))
        end

        def diarize(params)
          NemoSpeakers.assert_max_speakers(params[:maxSpeakers])
          form = wav_form(params.fetch(:audio))
          data = JSON.parse(post_form(resolve_config, '/v1/audio/diarizations', form), symbolize_names: true)
          segments = Array(data[:segments]).map { |seg| map_diarization(seg) }.sort_by { |seg| seg[:start] }
          { segments: }
        end

        def transcribe_stream(audio, params = {}, &)
          return enum_for(__method__, audio, params) unless block_given?

          run_nemo_stream(audio, params, &)
        end

        private

        def parse_transcript(data)
          result = { text: data[:text] || '' }
          return result unless data[:words]

          result[:words] = NemoSpeakers.map_words(data[:words])
          segments = NemoSpeakers.segments_from_words(result[:words])
          result[:segments] = segments if segments
          result
        end

        def map_diarization(seg)
          { start: seg[:start].is_a?(Numeric) ? seg[:start] : 0,
            end: seg[:end].is_a?(Numeric) ? seg[:end] : 0,
            speaker: NemoSpeakers.label(seg[:speaker]) || 'speaker_unknown' }
        end

        def resolve_config
          raw_url = non_empty(@config[:baseUrl]) || non_empty(ENV.fetch('NEMO_SPEECH_URL', nil)) || DEFAULT_URL
          raw_key = @config.key?(:apiKey) ? @config[:apiKey] : ENV.fetch('NEMO_SPEECH_API_KEY', nil)
          { base_url: raw_url.strip.sub(%r{/+\z}, '').delete_suffix('/v1'),
            api_key: non_empty(raw_key),
            timeout_ms: @config.fetch(:timeoutMs, DEFAULT_TIMEOUT_MS) }
        end

        def non_empty(value) = value.is_a?(String) && !value.empty? ? value : nil
      end
    end
  end
end
