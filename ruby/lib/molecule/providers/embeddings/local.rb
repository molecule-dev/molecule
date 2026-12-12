# frozen_string_literal: true

require 'timeout'

module Molecule
  module Providers
    module Embeddings
      # Resolves configuration and env defaults for local embeddings.
      module LocalConfig
        DEFAULT_MODEL = 'Xenova/bge-small-en-v1.5'
        DEFAULT_BATCH_SIZE = 32
        DEFAULT_TIMEOUT_MS = 300_000
        MAX_TIMEOUT_MS = 2_147_483_647

        module_function

        def resolve(config)
          resolve_model_opts(config).merge(resolve_runtime_opts(config))
        end

        def resolve_model_opts(config)
          local_path = config[:localModelPath] || ENV.fetch('MOL_EMBEDDINGS_LOCAL_MODEL_PATH', nil)
          { model: config[:model] || ENV['MOL_EMBEDDINGS_LOCAL_MODEL'] || DEFAULT_MODEL,
            pooling: config[:pooling] || 'cls', normalize: config.fetch(:normalize, true),
            local_model_path: local_path,
            cache_dir: config[:cacheDir] || ENV.fetch('MOL_EMBEDDINGS_LOCAL_CACHE_DIR', nil),
            allow_remote_models: resolve_allow_remote(config, local_path) }
        end

        def resolve_runtime_opts(config)
          { batch_size: resolve_batch(config[:batchSize]),
            inference_threads: positive_int(config[:inferenceThreads], ENV.fetch('MOL_EMBEDDINGS_LOCAL_THREADS', nil),
                                            1),
            request_timeout_ms: resolve_timeout(config[:requestTimeoutMs]) }
        end

        def resolve_allow_remote(config, local_path)
          config.key?(:allowRemoteModels) ? config[:allowRemoteModels] : local_path.nil?
        end

        def resolve_batch(configured)
          val = parse_num(configured, ENV.fetch('MOL_EMBEDDINGS_LOCAL_BATCH_SIZE', nil))
          val&.positive? ? [1, val.floor].max : DEFAULT_BATCH_SIZE
        end

        def resolve_timeout(configured)
          [MAX_TIMEOUT_MS,
           positive_int(configured, ENV.fetch('MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS', nil), DEFAULT_TIMEOUT_MS)].min
        end

        def positive_int(configured, env_val, fallback)
          val = parse_num(configured, env_val)
          val&.positive? ? [1, val.floor].max : fallback
        end

        def parse_num(configured, env_val)
          val = configured.nil? ? Float(env_val.to_s, exception: false) : configured
          val.is_a?(Numeric) && val.finite? ? val : nil
        end

        def validate_batch(batch)
          return batch if batch.is_a?(Array) && batch.all? { |vec| numeric_vector?(vec) }

          raise TypeError, 'Embedding model output must be a batch of numeric vectors'
        end

        def numeric_vector?(vec) = vec.is_a?(Array) && vec.all?(Numeric)
      end

      # Local serialized sentence-embeddings provider with bounded batching and lifecycle close.
      class Local
        NO_USAGE = { promptTokens: 0, totalTokens: 0 }.freeze

        def initialize(**config)
          @config = config
          @resolved = LocalConfig.resolve(config)
          @lock = Mutex.new
          @extractor = nil
          @closed = false
        end

        def name = 'local'
        def resolved_config = @resolved

        def close
          @lock.synchronize do
            @closed = true
            @extractor = nil
          end
          nil
        end

        def embed(params)
          inputs = params.fetch(:input).is_a?(Array) ? params[:input] : [params[:input]]
          return { embeddings: [], model: @resolved[:model], usage: NO_USAGE.dup } if inputs.empty?

          { embeddings: extract(inputs), model: @resolved[:model], usage: NO_USAGE.dup }
        end

        def embed_query(text) = extract([text]).first || []

        def embed_documents(texts)
          return [] if texts.empty?

          extract(texts)
        end

        private

        def extract(texts)
          @lock.synchronize do
            raise 'Local embeddings provider is closed' if @closed

            run_with_timeout(texts)
          end
        end

        def run_with_timeout(texts)
          Timeout.timeout(@resolved[:request_timeout_ms] / 1000.0) do
            @extractor ||= build_extractor
            @extractor.call(texts)
          end
        rescue Timeout::Error
          @extractor = nil
          raise "Local embeddings request timed out after #{@resolved[:request_timeout_ms]}ms"
        end

        def build_extractor
          return @config[:extractor] if @config[:extractor]
          return pipeline_extractor(@config[:pipeline]) if @config[:pipeline]

          raise 'Local embeddings: no ONNX runtime pipeline configured for Ruby — pass pipeline: or extractor:'
        end

        def pipeline_extractor(pipeline_fn)
          opts = { session_options: { intraOpNumThreads: @resolved[:inference_threads], interOpNumThreads: 1 } }
          pipe = pipeline_fn.call('feature-extraction', @resolved[:model], opts)
          lambda do |texts|
            texts.each_slice(@resolved[:batch_size]).flat_map { |batch| run_pipe_batch(pipe, batch) }
          end
        end

        def run_pipe_batch(pipe, batch)
          tensor = pipe.call(batch, pooling: @resolved[:pooling], normalize: @resolved[:normalize])
          LocalConfig.validate_batch(tensor.tolist)
        end
      end
    end
  end
end
