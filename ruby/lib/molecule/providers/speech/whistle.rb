# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module Speech
      # Raised when audio bytes are not decodable uncompressed WAV.
      class WhistleWavError < StandardError
        attr_reader :code

        def initialize(code, message)
          @code = code
          super(message)
        end
      end

      # Raised when the Whistle engine cannot be downloaded, loaded or executed.
      class WhistleEngineError < StandardError
        attr_reader :code

        def initialize(code, message)
          @code = code
          super(message)
        end
      end

      # Sample decoding and linear float32 resampling helpers for Whistle.
      module WhistlePcm
        FORMAT_PCM = 0x0001
        FORMAT_FLOAT = 0x0003

        module_function

        def f32(value) = [value].pack('e').unpack1('e')
        def to_bytes(audio) = audio.is_a?(Array) ? audio.pack('C*') : audio.to_s.b

        def resample_linear(samples, from_rate, to_rate)
          return samples if from_rate == to_rate

          ratio = from_rate.to_f / to_rate
          out_length = (samples.length / ratio).floor
          Array.new(out_length) { |i| interp(samples, i * ratio) }
        end

        def interp(samples, position)
          index = position.floor
          frac = position - index
          first = samples[index] || 0.0
          second = samples[index + 1].nil? ? first : samples[index + 1]
          f32(first + ((second - first) * frac))
        end

        def decode_frames(info)
          bytes_per = info[:bits] / 8
          stride = bytes_per * info[:channels]
          count = info[:data].bytesize / stride
          Array.new(count) { |frame| average_frame(info, frame * stride, bytes_per) }
        end

        def average_frame(info, base, bytes_per)
          sum = 0.0
          info[:channels].times do |ch|
            sum += read_sample(info[:data], base + (ch * bytes_per), info[:format], info[:bits])
          end
          f32(sum / info[:channels])
        end

        def read_sample(data, offset, format, bits)
          return data.byteslice(offset, 4).unpack1('e') if format == FORMAT_FLOAT

          case bits
          when 8 then (data.getbyte(offset) - 128) / 128.0
          when 16 then data.byteslice(offset, 2).unpack1('s<') / 32_768.0
          when 24 then read_i24(data, offset) / 8_388_608.0
          else data.byteslice(offset, 4).unpack1('l<') / 2_147_483_648.0
          end
        end

        def read_i24(data, offset)
          val = data.getbyte(offset) | (data.getbyte(offset + 1) << 8) | (data.getbyte(offset + 2) << 16)
          val >= 0x800000 ? val - 0x1000000 : val
        end
      end

      # Hostile-input-safe RIFF/WAVE container parser for Whistle.
      module WhistleWav
        SAMPLE_RATE = 16_000
        MIN_RATE = 4000
        MAX_RATE = 384_000
        FORMAT_NAMES = { 0x0006 => 'a-law', 0x0007 => 'μ-law', 0x0011 => 'IMA ADPCM',
                         0xfffe => 'WAVE_FORMAT_EXTENSIBLE' }.freeze

        module_function

        def decode_wav_to_mono_16k(audio)
          bytes = WhistlePcm.to_bytes(audio)
          check_riff(bytes)
          info = scan_chunks(bytes)
          validate_format(info)
          samples = WhistlePcm.resample_linear(WhistlePcm.decode_frames(info), info[:rate], SAMPLE_RATE)
          { samples:, sampleRate: SAMPLE_RATE, duration: samples.length.to_f / SAMPLE_RATE,
            sourceSampleRate: info[:rate] }
        end

        def check_riff(bytes)
          if bytes.bytesize < 12 || bytes.byteslice(0, 4) != 'RIFF'
            raise WhistleWavError.new('not-wav', 'audio is not a RIFF/WAVE file')
          end

          return if bytes.byteslice(8, 4) == 'WAVE'

          raise WhistleWavError.new('not-wav', 'RIFF container is not a WAVE file')
        end

        def scan_chunks(bytes)
          info = { format: 0, channels: 0, rate: 0, bits: 0, data: nil }
          offset = 12
          while offset + 8 <= bytes.bytesize
            id = bytes.byteslice(offset, 4)
            size = bytes.byteslice(offset + 4, 4).unpack1('V')
            parse_chunk(bytes, id, offset + 8, size, info)
            offset = offset + 8 + size + (size % 2)
          end
          info
        end

        def parse_chunk(bytes, id, body, size, info)
          return parse_fmt_chunk(bytes, body, info) if id == 'fmt '
          return unless id == 'data'

          info[:data] = bytes.byteslice(body, [size, bytes.bytesize - body].min)
        end

        def parse_fmt_chunk(bytes, body, info)
          raise WhistleWavError.new('truncated', 'fmt chunk is truncated') if body + 16 > bytes.bytesize

          info[:format], info[:channels], info[:rate] = bytes.byteslice(body, 8).unpack('vvV')
          info[:bits] = bytes.byteslice(body + 14, 2).unpack1('v')
        end

        def validate_format(info)
          validate_presence(info)
          validate_encoding(info)
          validate_rate(info[:rate])
        end

        def validate_presence(info)
          raise WhistleWavError.new('truncated', 'WAV file has no fmt chunk') unless fmt_present?(info)
          return unless info[:data].nil? || info[:data].empty?

          raise WhistleWavError.new('truncated', 'WAV file has no data chunk')
        end

        def fmt_present?(info)
          info[:format].positive? && info[:channels].positive? && info[:rate].positive?
        end

        def validate_encoding(info)
          unless [WhistlePcm::FORMAT_PCM, WhistlePcm::FORMAT_FLOAT].include?(info[:format])
            label = FORMAT_NAMES.fetch(info[:format], info[:format].to_s)
            raise WhistleWavError.new('unsupported-format',
                                      "WAV audio format #{label} is compressed or exotic — decode to " \
                                      'uncompressed PCM WAV first (e.g. ffmpeg -i in.webm out.wav)')
          end

          validate_bits(info[:format], info[:bits])
        end

        def validate_bits(format, bits)
          if format == WhistlePcm::FORMAT_FLOAT && bits != 32
            raise WhistleWavError.new('unsupported-format', "float WAV must be 32-bit, got #{bits}-bit")
          end

          return if [8, 16, 24, 32].include?(bits)

          raise WhistleWavError.new('unsupported-format',
                                    "unsupported PCM bit depth #{bits} (8/16/24/32-bit integer or 32-bit float)")
        end

        def validate_rate(rate)
          return if rate.between?(MIN_RATE, MAX_RATE)

          raise WhistleWavError.new('unsupported-format',
                                    "WAV sample rate #{rate} Hz is outside the supported range " \
                                    "(#{MIN_RATE}–#{MAX_RATE} Hz)")
        end
      end

      # Streaming linear resampler over float32 samples producing fixed-size blocks.
      class FloatBlockResampler
        def initialize(from_rate, to_rate, block_size)
          check_rate('fromRate', from_rate)
          check_rate('toRate', to_rate)
          check_block_size(block_size)
          @from_rate = from_rate
          @to_rate = to_rate
          @block_size = block_size
          @raw = []
          @raw_start = @produced = 0
        end

        def push(chunk)
          @raw.concat(chunk)
          return push_identity if @from_rate == @to_rate

          push_resampled
        end

        def flush
          return nil if @raw.empty?

          ratio = @from_rate.to_f / @to_rate
          last_abs = @raw_start + @raw.length - 1
          count = (last_abs / ratio).floor - @produced + 1
          return nil unless count.positive?

          emit_flush_block(count, ratio, last_abs)
        end

        private

        def check_rate(label, rate)
          return if rate.is_a?(Numeric) && rate.finite? && rate.positive?

          raise "FloatBlockResampler: #{label} must be a finite, positive sample rate (got #{rate})"
        end

        def check_block_size(size)
          return if size.is_a?(Numeric) && size.finite? && size.positive?

          raise "FloatBlockResampler: blockSize must be a finite, positive number of samples (got #{size})"
        end

        def push_identity
          blocks = []
          start = 0
          while start + @block_size <= @raw.length
            blocks << @raw[start, @block_size]
            start += @block_size
          end
          @raw = @raw[start..] || []
          blocks
        end

        def push_resampled
          ratio = @from_rate.to_f / @to_rate
          blocks = []
          while block_ready?(ratio)
            blocks << build_block(@block_size, ratio)
            @produced += @block_size
            advance_window(ratio)
          end
          blocks
        end

        def block_ready?(ratio)
          (((@produced + @block_size - 1) * ratio).floor + 1) <= @raw_start + @raw.length - 1
        end

        def build_block(count, ratio)
          Array.new(count) { |i| WhistlePcm.interp(@raw, ((@produced + i) * ratio) - @raw_start) }
        end

        def advance_window(ratio)
          keep_from = [((@produced * ratio).floor - @raw_start), @raw.length].min
          return unless keep_from.positive?

          @raw = @raw[keep_from..] || []
          @raw_start += keep_from
        end

        def emit_flush_block(count, ratio, last_abs)
          block = build_block(count, ratio)
          @produced += count
          if @from_rate == @to_rate
            @raw_start += @raw.length
            @raw = []
          else
            @raw_start = last_abs
            @raw = [@raw.last]
          end
          block
        end
      end

      # Language validation, keyword normalization and engine download helpers for Whistle.
      module WhistleSupport
        DEFAULT_ENGINE_URL = 'https://huggingface.co/Cactus-Compute/needle3/resolve/main/wasm/needle.js'
        DEFAULT_WEIGHTS_URL = 'https://huggingface.co/Cactus-Compute/whistle/resolve/main/whistle.cact'
        MAX_CLIP_SECONDS = 30
        LANGUAGES = %w[en de fr es it nl pl].freeze

        module_function

        def resolve_language(language)
          return nil if language.nil? || language.empty?

          base = language.split('-').first.downcase
          return base if LANGUAGES.include?(base)

          raise "Whistle transcribes #{LANGUAGES.join(', ')} — not '#{language}' " \
                '(use @molecule/api-ai-speech-openai for other languages)'
        end

        def normalize_keywords(keywords)
          return nil if keywords.nil?

          joined = keywords.is_a?(Array) ? keywords.join("\n") : keywords.to_s
          joined.empty? ? nil : joined
        end

        def pcm16_to_float(bytes)
          bytes.unpack('s<*').map { |sample| WhistlePcm.f32(sample / 32_768.0) }
        end

        def read_engine_file(path, url, file, timeout_ms)
          return read_local_file(path, file) unless path.nil?

          fetch_remote_file(url, file, timeout_ms)
        end

        def read_local_file(path, file)
          File.binread(path)
        rescue StandardError => e
          raise WhistleEngineError.new('download-failed',
                                       "Whistle engine file #{file} could not be read from #{path}: #{e.message}")
        end

        def fetch_remote_file(url, file, timeout_ms)
          response = Molecule::HTTP.get(url, responseType: 'text', timeout: timeout_ms)
          check_download_status(response.fetch(:status), url, file)
          response[:data].to_s.b
        rescue WhistleEngineError
          raise
        rescue Molecule::HTTP::Error => e
          handle_fetch_error(e, url, file)
        rescue StandardError => e
          raise WhistleEngineError.new('download-failed',
                                       "Whistle engine file #{file} could not be fetched from #{url}: #{e.message}")
        end

        def check_download_status(status, url, file)
          return if (200..299).cover?(status)

          raise WhistleEngineError.new('download-failed',
                                       "Whistle engine file #{file} fetch failed: HTTP #{status} from #{url}")
        end

        def handle_fetch_error(error, url, file)
          if error.response
            status = error.response.fetch(:status)
            raise WhistleEngineError.new('download-failed',
                                         "Whistle engine file #{file} fetch failed: HTTP #{status} from #{url}")
          end

          raise WhistleEngineError.new('download-failed',
                                       "Whistle engine file #{file} could not be fetched from #{url}: #{error.message}")
        end
      end

      # Process-global stream mutex and chunk byte-alignment helpers for Whistle.
      module WhistleStreamLock
        STREAM_MUTEX = Mutex.new

        private

        def rejoin_even(chunk, ctx)
          bytes = ctx[:held] ? ctx[:held] + chunk : chunk
          ctx[:held] = nil
          return bytes unless bytes.bytesize.odd?

          ctx[:held] = bytes.byteslice(-1, 1)
          bytes.byteslice(0, bytes.bytesize - 1)
        end

        def lock_stream(ctx)
          return if ctx[:locked]

          STREAM_MUTEX.lock
          ctx[:locked] = true
        end

        def release_stream_lock(ctx)
          return unless ctx[:locked]

          safe_stop(ctx[:engine]) if ctx[:started] && !ctx[:ended]
          STREAM_MUTEX.unlock
        end

        def safe_stop(engine)
          engine.stream_stop
        rescue StandardError
          nil
        end

        def aborted?(signal) = signal.respond_to?(:aborted?) && signal.aborted?
      end

      # Streaming execution loop for Whistle.
      module WhistleStreaming
        include WhistleStreamLock

        private

        def run_whistle_stream(audio, params, &)
          source_rate = params.fetch(:sampleRate, WhistleWav::SAMPLE_RATE)
          validate_stream_rate(source_rate)
          ctx = build_stream_ctx(source_rate, params)
          drive_whistle_stream(audio, ctx, &)
        end

        def validate_stream_rate(rate)
          return if rate.is_a?(Numeric) && rate.finite? && rate.positive?

          raise "Whistle streaming needs a finite, positive sampleRate (got #{rate})."
        end

        def build_stream_ctx(source_rate, params)
          engine = load_engine
          opts = { language: WhistleSupport.resolve_language(params[:language] || @config[:defaultLanguage]),
                   keywords: WhistleSupport.normalize_keywords(params[:prompt] || @config[:defaultKeywords]) }
          resampler = FloatBlockResampler.new(source_rate, WhistleWav::SAMPLE_RATE, WhistleWav::SAMPLE_RATE)
          { engine:, opts:, resampler:, signal: params[:signal],
            held: nil, committed: +'', last_pending: nil, locked: false, started: false, ended: false }
        end

        def drive_whistle_stream(audio, ctx, &)
          process_chunks(audio, ctx, &)
          flush_whistle_stream(ctx, &)
        ensure
          release_stream_lock(ctx)
        end

        def process_chunks(audio, ctx, &block)
          audio.each do |chunk|
            break if aborted?(ctx[:signal])

            bytes = rejoin_even(WhistlePcm.to_bytes(chunk), ctx)
            ctx[:resampler].push(WhistleSupport.pcm16_to_float(bytes)).each do |pcm|
              break if aborted?(ctx[:signal])

              step_stream(ctx, pcm, &block)
            end
          end
        end

        def step_stream(ctx, pcm, &)
          lock_stream(ctx)
          return if aborted?(ctx[:signal])

          ctx[:started] = true
          emit_pass(ctx[:engine].stream_process(pcm, ctx[:opts]), ctx, &)
        end

        def emit_pass(pass, ctx, &)
          commit_text(pass[:text].to_s.strip, ctx, &)
          emit_pending(pass[:pending].to_s.strip, ctx, &)
        end

        def commit_text(text, ctx)
          return if text.empty?

          ctx[:committed] << (ctx[:committed].empty? ? text : " #{text}")
          yield({ type: 'delta', text: })
        end

        def emit_pending(pending, ctx)
          if pending.empty?
            ctx[:last_pending] = nil
          elsif pending != ctx[:last_pending]
            ctx[:last_pending] = pending
            yield({ type: 'partial', text: pending })
          end
        end

        def flush_whistle_stream(ctx, &)
          return if aborted?(ctx[:signal])

          flush_resampler_tail(ctx, &)
          return if aborted?(ctx[:signal])

          stop_whistle_session(ctx, &)
          yield({ type: 'final', text: ctx[:committed].dup }) unless ctx[:committed].empty?
        end

        def flush_resampler_tail(ctx, &)
          tail_block = ctx[:resampler].flush
          flush_tail_block(ctx, tail_block, &) if tail_block && !tail_block.empty?
        end

        def flush_tail_block(ctx, block_pcm, &)
          lock_stream(ctx)
          return if aborted?(ctx[:signal])

          ctx[:started] = true
          commit_text(ctx[:engine].stream_process(block_pcm, ctx[:opts])[:text].to_s.strip, ctx, &)
        end

        def stop_whistle_session(ctx, &)
          return unless ctx[:started]

          stop = ctx[:engine].stream_stop
          ctx[:ended] = true
          commit_text(stop[:text].to_s.strip, ctx, &)
        end
      end

      # Whistle in-process speech-to-text provider with WAV decoding, windowing and streaming.
      class Whistle
        include WhistleStreaming

        def initialize(**config)
          @config = config
        end

        def name = 'whistle'
        def streaming_append_only? = true

        def transcribe(params)
          decoded = WhistleWav.decode_wav_to_mono_16k(params.fetch(:audio))
          opts = transcribe_options(params)
          engine = load_engine
          state = { text: +'', detected: nil, segments: [], words: [], seg_id: 0 }
          run_windows(decoded[:samples], engine, opts, state)
          format_result(state, decoded[:duration])
        end

        def transcribe_stream(audio, params = {}, &)
          return enum_for(__method__, audio, params) unless block_given?

          run_whistle_stream(audio, params, &)
        end

        private

        def transcribe_options(params)
          { language: WhistleSupport.resolve_language(params[:language] || @config[:defaultLanguage]),
            keywords: WhistleSupport.normalize_keywords(params[:prompt] || @config[:defaultKeywords]),
            word_timestamps: %w[word both].include?(params[:timestampGranularity]) }
        end

        def run_windows(samples, engine, opts, state)
          window_size = WhistleSupport::MAX_CLIP_SECONDS * WhistleWav::SAMPLE_RATE
          0.step(samples.length - 1, window_size) do |start|
            window = samples[start, window_size]
            accumulate_window(engine.transcribe(window, opts), start, window.length, state)
          end
        end

        def accumulate_window(res, start, length, state)
          record_language(state, res[:language])
          chunk_text = res[:text].to_s.strip
          return if chunk_text.empty?

          offset = start.to_f / WhistleWav::SAMPLE_RATE
          append_segment(state, offset, offset + (length.to_f / WhistleWav::SAMPLE_RATE), chunk_text)
          append_words(state[:words], res[:words], offset)
        end

        def record_language(state, language)
          state[:detected] ||= language unless language.to_s.empty?
        end

        def append_segment(state, offset, finish, text)
          state[:text] << (state[:text].empty? ? text : " #{text}")
          state[:segments] << { id: state[:seg_id], start: offset, end: finish, text: }
          state[:seg_id] += 1
        end

        def append_words(target, words, offset)
          Array(words).each do |word|
            target << { word: word[:word], start: word[:start] + offset, end: word[:end] + offset }
          end
        end

        def format_result(state, duration)
          result = { text: state[:text], duration: }
          result[:language] = state[:detected] unless state[:detected].nil?
          result[:segments] = state[:segments] unless state[:segments].empty?
          result[:words] = state[:words] unless state[:words].empty?
          result
        end

        def load_engine
          source = resolve_source
          return @config[:engine] if @config[:engine]
          return @config[:engineLoader].call(source) if @config[:engineLoader]

          fetch_all_files(source)
          raise WhistleEngineError.new('load-failed',
                                       'Whistle WASM runtime is not available in Ruby; pass engine: or engineLoader:')
        end

        def resolve_source
          engine_path = @config.fetch(:enginePath) { ENV.fetch('NEEDLE_ENGINE_PATH', nil) }
          wasm_path = @config.fetch(:wasmPath) { ENV.fetch('NEEDLE_WASM_PATH', nil) }
          if engine_path.nil? != wasm_path.nil?
            raise 'enginePath and wasmPath must be set together (local needle.js and needle.wasm)'
          end

          build_source(engine_path, wasm_path)
        end

        def build_source(engine_path, wasm_path)
          js_url = @config[:engineUrl] || ENV['WHISTLE_ENGINE_URL'] || WhistleSupport::DEFAULT_ENGINE_URL
          weights_url = @config[:weightsUrl] || ENV['WHISTLE_WEIGHTS_URL'] || WhistleSupport::DEFAULT_WEIGHTS_URL
          weights_path = @config.fetch(:weightsPath) { ENV.fetch('NEEDLE_WHISTLE_WEIGHTS', nil) }
          wasm_url = URI.join(URI.join('file:///whistle-shim/', js_url), 'needle.wasm').to_s
          { jsUrl: js_url, wasmUrl: wasm_url, weightsUrl: weights_url,
            enginePath: engine_path, wasmPath: wasm_path, weightsPath: weights_path }.compact
        end

        def fetch_all_files(source)
          timeout = @config.fetch(:downloadTimeoutMs, 120_000)
          WhistleSupport.read_engine_file(source[:enginePath], source[:jsUrl], 'needle.js', timeout)
          WhistleSupport.read_engine_file(source[:wasmPath], source[:wasmUrl], 'needle.wasm', timeout)
          WhistleSupport.read_engine_file(source[:weightsPath], source[:weightsUrl], 'whistle.cact', timeout)
        end
      end
    end
  end
end
