# frozen_string_literal: true

require_relative '../../http'

module Molecule
  module Providers
    module Embeddings
      # Task prefixes, Matryoshka truncation and setting validation for EmbeddingGemma 2.
      module EmbeddingGemmaMath
        DEFAULT_MODEL = 'onnx-community/embeddinggemma-2-ONNX'
        DEFAULT_BATCH_SIZE = 16
        MATRYOSHKA_DIMENSIONS = [768, 512, 256, 128].freeze
        DTYPES = %w[fp32 fp16 q8 q4 q4f16].freeze
        DEVICES = %w[cpu webgpu wasm].freeze
        MODALITIES = %w[text image audio].freeze
        TASK_NAMES = {
          'search' => 'search result', 'question-answering' => 'question answering',
          'fact-checking' => 'fact checking', 'code-retrieval' => 'code retrieval',
          'classification' => 'classification', 'clustering' => 'clustering',
          'similarity' => 'sentence similarity'
        }.freeze
        SYMMETRIC_TASKS = %w[classification clustering similarity].freeze
        ALREADY_PREFIXED = /\A(task|title): /

        module_function

        def embedding_task?(value) = TASK_NAMES.key?(value)

        def apply_task_prefix(text, task, input_type)
          return text if ALREADY_PREFIXED.match?(text)
          return "task: #{TASK_NAMES[task]} | query: #{text}" if input_type == 'query' || SYMMETRIC_TASKS.include?(task)

          "title: none | text: #{text}"
        end

        def truncate_embedding(vector, dimensions)
          return vector if vector.length <= dimensions

          head = vector[0, dimensions]
          norm = Math.sqrt(head.sum { |val| val * val })
          norm.positive? ? head.map { |val| val / norm } : head
        end

        def one_of(value, allowed, name)
          return value if allowed.include?(value)

          raise "EmbeddingGemma: #{name} must be one of #{allowed.join(', ')} (got \"#{value}\")"
        end

        def check_dimensions(dimensions)
          return dimensions if MATRYOSHKA_DIMENSIONS.include?(dimensions)

          raise "EmbeddingGemma: dimensions must be one of #{MATRYOSHKA_DIMENSIONS.join(', ')} " \
                "(got #{dimensions}) — only these sizes are trained."
        end

        def embedding_vectors(output)
          unless output.is_a?(Hash) && output.key?(:sentence_embedding)
            raise TypeError, 'EmbeddingGemma: model output is missing sentence_embedding'
          end

          tensor = output[:sentence_embedding]
          raise TypeError, 'EmbeddingGemma: sentence_embedding must be a tensor' unless tensor.respond_to?(:tolist)

          validate_matrix(tensor.tolist)
        end

        def validate_matrix(vectors)
          return vectors if vectors.is_a?(Array) && vectors.all? { |vec| numeric_vector?(vec) }

          raise TypeError, 'EmbeddingGemma: sentence_embedding must contain numeric vectors'
        end

        def numeric_vector?(vec) = vec.is_a?(Array) && vec.all?(Numeric)
      end

      # WAV decoding and linear resampling for EmbeddingGemma 2 audio inputs.
      module EmbeddingGemmaWav
        module_function

        def f32(value) = [value].pack('e').unpack1('e')

        def decode_wav(bytes)
          raw = bytes.is_a?(Array) ? bytes.pack('C*') : bytes.to_s.b
          unless raw.bytesize >= 12 && raw.byteslice(0, 4) == 'RIFF' && raw.byteslice(8, 4) == 'WAVE'
            raise 'EmbeddingGemma: audio must be a WAV file (RIFF/WAVE) in Node — convert MP3/OGG/etc. to WAV first.'
          end

          info = parse_wav_chunks(raw)
          validate_wav(info)
          { samples: decode_frames(info), sampleRate: info[:rate] }
        end

        def parse_wav_chunks(raw)
          info = { format: 0, channels: 0, rate: 0, bits: 0, data: nil }
          offset = 12
          while offset + 8 <= raw.bytesize
            id = raw.byteslice(offset, 4)
            size = raw.byteslice(offset + 4, 4).unpack1('V')
            break if read_wav_chunk(raw, id, offset, size, info) == :done

            offset += 8 + size + (size % 2)
          end
          info
        end

        def read_wav_chunk(raw, id, offset, size, info)
          if id == 'fmt '
            read_fmt(raw, offset, size, info)
            :next
          elsif id == 'data'
            info[:data] = raw.byteslice(offset + 8, [size, raw.bytesize - (offset + 8)].min)
            :done
          end
        end

        def read_fmt(raw, offset, size, info)
          info[:format], info[:channels], info[:rate] = raw.byteslice(offset + 8, 8).unpack('vvV')
          info[:bits] = raw.byteslice(offset + 22, 2).unpack1('v')
          info[:format] = raw.byteslice(offset + 32, 2).unpack1('v') if info[:format] == 0xfffe && size >= 26
        end

        def validate_wav(info)
          return if supported_wav?(info) && info[:channels] >= 1 && info[:rate] >= 1 && info[:data]

          raise "EmbeddingGemma: unsupported WAV encoding (format #{info[:format]}, #{info[:bits]}-bit, " \
                "#{info[:channels]} channel(s)) — use integer PCM or 32-bit float."
        end

        def supported_wav?(info)
          (info[:format] == 1 && [8, 16, 24, 32].include?(info[:bits])) ||
            (info[:format] == 3 && [32, 64].include?(info[:bits]))
        end

        def decode_frames(info)
          bytes_per = info[:bits] / 8
          stride = bytes_per * info[:channels]
          frames = info[:data].bytesize / stride
          Array.new(frames) { |frame| average_frame(info, frame * stride, bytes_per) }
        end

        def average_frame(info, base, bytes_per)
          sum = 0.0
          info[:channels].times do |ch|
            sum += read_sample(info[:data], base + (ch * bytes_per), info[:format], info[:bits])
          end
          f32(sum / info[:channels])
        end

        def read_sample(data, offset, format, bits)
          if format == 3
            return bits == 64 ? data.byteslice(offset, 8).unpack1('E') : data.byteslice(offset, 4).unpack1('e')
          end

          read_int_sample(data, offset, bits)
        end

        def read_int_sample(data, offset, bits)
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

        def resample(audio, target_rate)
          return audio[:samples] if audio[:sampleRate] == target_rate

          samples = audio[:samples]
          ratio = audio[:sampleRate].to_f / target_rate
          length = (samples.length / ratio).floor
          last = samples.length - 1
          Array.new(length) { |i| interp_sample(samples, i * ratio, last) }
        end

        def interp_sample(samples, position, last)
          index = position.floor
          frac = position - index
          nxt = samples[[index + 1, last].min] || 0.0
          f32(((samples[index] || 0.0) * (1 - frac)) + (nxt * frac))
        end
      end

      # Media source unwrapping, fetching and 16 kHz audio loading for EmbeddingGemma 2.
      module EmbeddingGemmaMedia
        AUDIO_SAMPLE_RATE = 16_000
        WAV_MIME_RE = %r{\Aaudio/(wav|wave|x-wav|vnd\.wave)\z}i

        module_function

        def unwrap_media_source(source)
          return { data: source[:data], mime_type: source[:mimeType] } if source.is_a?(Hash)

          { data: source, mime_type: nil }
        end

        def read_media_bytes(data)
          return data.pack('C*') if data.is_a?(Array)
          return data if binary_string?(data)
          return fetch_media(data) if %r{\Ahttps?://}i.match?(data.to_s)

          File.binread(data)
        end

        def binary_string?(data) = data.is_a?(String) && data.encoding == Encoding::BINARY

        def fetch_media(url)
          response = Molecule::HTTP.get(url, responseType: 'text')
          status = response.fetch(:status)
          raise "EmbeddingGemma: fetching media #{url} failed with HTTP #{status}" unless (200..299).cover?(status)

          response[:data].to_s.b
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          raise "EmbeddingGemma: fetching media #{url} failed with HTTP #{e.response.fetch(:status)}"
        end

        def load_audio(source)
          unwrapped = unwrap_media_source(source)
          mime = unwrapped[:mime_type]
          if mime && !WAV_MIME_RE.match?(mime)
            raise "EmbeddingGemma: audio must be WAV in Node (got #{mime}) — convert it to WAV first."
          end

          EmbeddingGemmaWav.resample(
            EmbeddingGemmaWav.decode_wav(read_media_bytes(unwrapped[:data])), AUDIO_SAMPLE_RATE
          )
        end
      end

      # Settings resolution for EmbeddingGemma 2 config and env vars.
      module EmbeddingGemmaSettings
        VIDEO_ERR = 'EmbeddingGemma: video is not supported in Node — Transformers.js decodes video only in ' \
                    'a browser. Embed sampled frames as images, or use @molecule/api-ai-embeddings-gemini.'

        module_function

        def resolve(config)
          resolve_runtime(config).merge(
            modalities: resolve_modalities(config[:modalities]),
            dimensions: resolve_dimensions(config[:dimensions]),
            task: resolve_task(config[:task]),
            apply_prefixes: config.fetch(:applyPrefixes, true),
            batch_size: resolve_batch_size(config[:batchSize])
          )
        end

        def resolve_runtime(config)
          { model: config[:model] || ENV['MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL'] || EmbeddingGemmaMath::DEFAULT_MODEL,
            dtype: EmbeddingGemmaMath.one_of(resolve_dtype(config[:dtype]), EmbeddingGemmaMath::DTYPES, 'dtype'),
            device: EmbeddingGemmaMath.one_of(resolve_device(config[:device]), EmbeddingGemmaMath::DEVICES, 'device') }
        end

        def resolve_modalities(configured)
          raw = configured || ENV.fetch('MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES', 'text')
                                 .split(',').map(&:strip).reject(&:empty?)
          raw.each do |mod|
            raise VIDEO_ERR if mod == 'video'

            EmbeddingGemmaMath.one_of(mod, EmbeddingGemmaMath::MODALITIES, 'each modality')
          end
          (['text'] + raw).uniq
        end

        def resolve_task(configured)
          task = configured || ENV['MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK'] || 'search'
          raise "EmbeddingGemma: unknown task \"#{task}\"" unless EmbeddingGemmaMath.embedding_task?(task)

          task
        end

        def resolve_dtype(configured) = configured || ENV['MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE'] || 'q8'
        def resolve_device(configured) = configured || ENV['MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE'] || 'cpu'

        def resolve_dimensions(configured)
          raw = configured.nil? ? ENV.fetch('MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS', '768').to_i : configured
          EmbeddingGemmaMath.check_dimensions(raw)
        end

        def resolve_batch_size(configured)
          raw = ENV.fetch('MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE', '')
          val = configured.nil? ? Float(raw, exception: false) : configured
          valid_batch?(val) ? val.floor : EmbeddingGemmaMath::DEFAULT_BATCH_SIZE
        end

        def valid_batch?(val) = val.is_a?(Numeric) && val.finite? && val >= 1
      end

      # Multimodal input validation and interleaved encoding for EmbeddingGemma 2.
      module EmbeddingGemmaMultimodal
        VIDEO_INPUT_ERR = 'EmbeddingGemma: video is not supported in Node (Transformers.js decodes video only in ' \
                          'a browser) — embed sampled frames as images.'

        private

        def embed_one(input, task, input_type)
          validate_content_input(input)
          if input[:image].nil? && input[:audio].nil?
            return embed_texts([prefix(input[:text].to_s, task, input_type)]).first || []
          end

          embed_multimodal(input, task, input_type)
        end

        def validate_content_input(input)
          raise VIDEO_INPUT_ERR unless input[:video].nil?
          raise 'EmbeddingGemma: an embedContent input needs text, image or audio' if empty_content?(input)

          %w[image audio].each { |kind| check_modality_loaded(kind, !input[kind.to_sym].nil?) }
        end

        def empty_content?(input) = input[:text].nil? && input[:image].nil? && input[:audio].nil?

        def check_modality_loaded(kind, present)
          return unless present && !@settings[:modalities].include?(kind)

          raise "EmbeddingGemma: #{kind} input needs the #{kind} encoder — create the provider with " \
                "modalities: ['text', '#{kind}'] (or MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES=text,#{kind})."
        end

        def embed_multimodal(input, task, input_type)
          runtime = loaded
          processor = runtime[:processor]
          raise 'EmbeddingGemma: processor not loaded' unless processor

          inputs = process_multimodal(runtime, processor, input, task, input_type)
          EmbeddingGemmaMath.embedding_vectors(runtime[:model].call(inputs)).first || []
        end

        def process_multimodal(runtime, processor, input, task, input_type)
          image = load_image_input(runtime, input[:image])
          audio = input[:audio].nil? ? nil : EmbeddingGemmaMedia.load_audio(input[:audio])
          return processor.call(nil, image, audio) if input[:text].nil?

          call_interleaved(processor, input[:text], image, audio, { task:, input_type: })
        end

        def call_interleaved(processor, raw_text, image, audio, opts)
          text = append_markers(raw_text, !image.nil?, !audio.nil?)
          prefixed = prefix(text, opts[:task], opts[:input_type])
          processor.call([prefixed], wrap_media(image), wrap_media(audio))
        end

        def wrap_media(item) = item.nil? ? nil : [[item]]

        def load_image_input(runtime, source)
          return nil if source.nil?

          runtime[:load_image].call(EmbeddingGemmaMedia.unwrap_media_source(source)[:data])
        end

        def append_markers(text, has_image, has_audio)
          out = text.dup
          out << ' <|image|>' if has_image && !out.include?('<|image|>')
          out << ' <|audio|>' if has_audio && !out.include?('<|audio|>')
          out
        end
      end

      # EmbeddingGemma 2 multimodal local embeddings provider.
      class EmbeddingGemma
        include EmbeddingGemmaMultimodal

        NO_USAGE = { promptTokens: 0, totalTokens: 0 }.freeze

        def initialize(**config)
          @config = config
          @settings = EmbeddingGemmaSettings.resolve(config)
          @loaded = nil
          @lock = Mutex.new
        end

        def name = 'embeddinggemma'
        def modalities = @settings[:modalities]

        def embed(params)
          texts = Array(params.fetch(:input))
          return empty_embed_result if texts.empty?

          vectors = embed_prefixed(texts, params[:task] || @settings[:task], params[:inputType] || 'document')
          { embeddings: finish(vectors, params[:dimensions]), model: @settings[:model], usage: NO_USAGE.dup }
        end

        def embed_query(text)
          vector = embed_texts([prefix(text, @settings[:task], 'query')]).first || []
          finish([vector], nil).first || []
        end

        def embed_documents(texts)
          return [] if texts.empty?

          finish(embed_texts(texts.map { |text| prefix(text, @settings[:task], 'document') }), nil)
        end

        def embed_content(params)
          task = params[:task] || @settings[:task]
          input_type = params[:inputType] || 'document'
          vectors = params.fetch(:inputs).map { |input| embed_one(input, task, input_type) }
          { embeddings: finish(vectors, params[:dimensions]), model: @settings[:model], usage: NO_USAGE.dup }
        end

        private

        def empty_embed_result = { embeddings: [], model: @settings[:model], usage: NO_USAGE.dup }

        def embed_prefixed(texts, task, input_type)
          embed_texts(texts.map { |text| prefix(text, task, input_type) })
        end

        def prefix(text, task, input_type)
          @settings[:apply_prefixes] ? EmbeddingGemmaMath.apply_task_prefix(text, task, input_type) : text
        end

        def finish(vectors, dimensions)
          size = EmbeddingGemmaMath.check_dimensions(dimensions.nil? ? @settings[:dimensions] : dimensions)
          vectors.map { |vec| EmbeddingGemmaMath.truncate_embedding(vec, size) }
        end

        def loaded
          @lock.synchronize do
            return @loaded if @loaded

            loader = @config[:loader] || method(:missing_runtime)
            @loaded = loader.call(@config, @settings)
          end
        end

        def missing_runtime(_config, _settings)
          raise 'EmbeddingGemma: no ONNX runtime loader configured for Ruby — pass loader:'
        end

        def embed_texts(texts)
          runtime = loaded
          texts.each_slice(@settings[:batch_size]).flat_map do |batch|
            inputs = runtime[:tokenizer].call(batch, padding: true, truncation: true)
            EmbeddingGemmaMath.embedding_vectors(runtime[:model].call(inputs))
          end
        end
      end
    end
  end
end
