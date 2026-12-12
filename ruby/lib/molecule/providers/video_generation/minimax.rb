# frozen_string_literal: true

require 'base64'
require 'json'
require 'uri'
require_relative '../../http'
require_relative '../../secrets'
require_relative 'common'

module Molecule
  module Providers
    module VideoGeneration
      # Error raised when the MiniMax video API refuses or fails a request.
      class MinimaxVideoError < VideoError; end

      # Resolution bucket snapping, aspect-ratio matching and image encoding for MiniMax H3.
      module MinimaxGeometry
        MODELS = %w[MiniMax-H3 MiniMax-H3-Highspeed MiniMax-H3-Lite MiniMax-H3-Max].freeze
        RESOLUTIONS = %w[480P 768P 2K].freeze
        RATIOS = %w[21:9 16:9 4:3 1:1 3:4 9:16].freeze
        DEFAULT_BASE_URL = 'https://api.minimax.io'
        DEFAULT_MODEL = 'MiniMax-H3'
        DEFAULT_DURATION_SECONDS = 5
        DEFAULT_RESOLUTION = '768P'
        DEFAULT_RATIO = '16:9'
        DEFAULT_TIMEOUT_MS = 120_000
        SUBMIT_PATH = '/v2/video_generation'
        STATE_MAP = { 'queued' => 'pending', 'running' => 'processing', 'succeeded' => 'completed',
                      'failed' => 'failed', 'cancelled' => 'failed' }.freeze

        module_function

        def to_image_url(input)
          if input.is_a?(String) && input.encoding != Encoding::BINARY &&
             %r{\A(https?://|mm_file:|data:)}i.match?(input.strip)
            return input.strip
          end

          img = Common.to_bytes(input)
          "data:#{img[:mime_type]};base64,#{Base64.strict_encode64(img[:bytes])}"
        end

        def resolution_bucket(width, height)
          short_edge = [width, height].min
          return '480P' if short_edge <= 624
          return '768P' if short_edge <= 1104

          '2K'
        end

        def nearest_ratio(width, height)
          target = Math.log(width.to_f / height)
          RATIOS.min_by do |ratio|
            rw, rh = ratio.split(':').map(&:to_f)
            (Math.log(rw / rh) - target).abs
          end
        end

        def parse_dimensions(raw)
          match = /\A(\d+)x(\d+)\z/.match(raw.to_s.strip)
          return nil unless match

          w = match[1].to_i
          h = match[2].to_i
          w.positive? && h.positive? ? [w, h] : nil
        end

        def iso_from_unix_seconds(seconds)
          return nil unless seconds.is_a?(Numeric) && seconds.finite? && seconds >= 0

          Common.iso_from_unix(seconds)
        end

        def map_state(raw)
          STATE_MAP.fetch(raw) do
            raise %(MiniMax API reported an unrecognized task status "#{raw}" — the API may have changed.)
          end
        end
      end

      # Parameter validation and HTTP transport for MiniMax H3 video generation.
      module MinimaxSupport
        private

        def resolve_duration(params, model)
          val = params[:durationSeconds]
          return MinimaxGeometry::DEFAULT_DURATION_SECONDS if val.nil?

          unless val.is_a?(Numeric) && val.finite?
            raise MinimaxVideoError.new(%("durationSeconds" must be a finite number of seconds (got #{val}).), 400)
          end

          check_duration_range(val, model == 'MiniMax-H3-Max' ? 5 : 4, model)
        end

        def check_duration_range(val, minimum, model)
          duration = Common.js_round(val)
          return duration if duration.between?(minimum, 15)

          raise MinimaxVideoError.new(%("durationSeconds" must be #{minimum}-15 for #{model} (got #{val}).), 400)
        end

        def resolve_resolution(params, model)
          bucket = pick_bucket(params)
          if bucket == '2K' && model != 'MiniMax-H3'
            raise MinimaxVideoError.new(%("resolution" 2K is only available on MiniMax-H3 (model is "#{model}").), 400)
          end

          if bucket == '480P' && model == 'MiniMax-H3'
            raise MinimaxVideoError.new('"resolution" 480P is not available on MiniMax-H3 (768P or 2K only).', 400)
          end

          bucket
        end

        def pick_bucket(params)
          return bucket_from_string(params[:resolution]) unless params[:resolution].nil?
          return MinimaxGeometry::DEFAULT_RESOLUTION if params[:width].nil? || params[:height].nil?

          bucket_from_wh(params[:width], params[:height])
        end

        def bucket_from_string(raw)
          dims = MinimaxGeometry.parse_dimensions(raw)
          return MinimaxGeometry.resolution_bucket(dims[0], dims[1]) if dims

          raise MinimaxVideoError.new(%("resolution" must be a "WxH" string like "1920x1080" (got "#{raw}").), 400)
        end

        def bucket_from_wh(width, height)
          unless finite_num?(width) && finite_num?(height)
            raise MinimaxVideoError.new(%("width"/"height" must be finite pixel counts (got #{width}x#{height}).), 400)
          end

          MinimaxGeometry.resolution_bucket(width, height)
        end

        def finite_num?(value) = value.is_a?(Numeric) && value.finite?

        def resolve_ratio(params, model)
          return adaptive_ratio(model) unless params[:image].nil?

          dims = explicit_dimensions(params)
          dims ? MinimaxGeometry.nearest_ratio(dims[0], dims[1]) : MinimaxGeometry::DEFAULT_RATIO
        end

        def adaptive_ratio(model)
          return 'adaptive' unless model == 'MiniMax-H3-Lite'

          raise MinimaxVideoError.new(
            'MiniMax-H3-Lite does not support the adaptive ratio, and image-to-video is always adaptive — ' \
            'this model cannot do image-to-video.', 400
          )
        end

        def explicit_dimensions(params)
          return MinimaxGeometry.parse_dimensions(params[:resolution]) unless params[:resolution].nil?
          return [params[:width], params[:height]] if !params[:width].nil? && !params[:height].nil?

          nil
        end
      end

      # HTTP JSON transport and error parsing for MiniMax H3 video API.
      module MinimaxTransport
        include MinimaxSupport

        private

        def call_json(cfg, path, method, body, has_body: false)
          url = "#{cfg[:base_url]}#{path}"
          response = perform_json(url, cfg, method, body, has_body)
          raise_api_error(response) unless (200..299).cover?(response.fetch(:status))
          JSON.parse(response[:data].to_s, symbolize_names: true)
        rescue JSON::ParserError => e
          raise MinimaxVideoError.new(
            "MiniMax API error (502): 2xx response with a non-JSON body (HTTP #{response[:status]}): #{e.message}", 502
          )
        end

        def perform_json(url, cfg, method, body, has_body)
          headers = { 'authorization' => "Bearer #{cfg[:api_key]}" }
          headers['content-type'] = 'application/json' if has_body
          opts = { headers:, responseType: 'text', timeout: cfg[:timeout_ms] }
          return Molecule::HTTP.post(url, body, **opts) if method == :post

          Molecule::HTTP.get(url, **opts)
        rescue Molecule::HTTP::Error => e
          e.response || raise(MinimaxVideoError.new("MiniMax request to #{url} failed: #{e.message}", 0))
        rescue StandardError => e
          raise MinimaxVideoError.new("MiniMax request to #{url} failed: #{e.message}", 0)
        end

        def raise_api_error(response)
          status = response.fetch(:status)
          detail, code = parse_api_error(response[:data].to_s, status)
          raise MinimaxVideoError.new("MiniMax API error (#{status}): #{detail}", status, code)
        end

        def parse_api_error(text, status)
          parsed = JSON.parse(text, symbolize_names: true)
          [extract_message(parsed) || "HTTP #{status}", extract_code(parsed)]
        rescue JSON::ParserError
          [!text.empty? && text.length < 300 ? text : "HTTP #{status}", nil]
        end

        def extract_message(parsed)
          return nil unless parsed.is_a?(Hash)

          msg = parsed.dig(:error, :message) || parsed.dig(:base_resp, :status_msg) || parsed[:message]
          msg.to_s.empty? ? nil : msg
        end

        def extract_code(parsed)
          err = parsed[:error] if parsed.is_a?(Hash)
          return nil unless err.is_a?(Hash)

          raw = err[:code].nil? ? err[:type] : err[:code]
          raw&.to_s
        end
      end

      # Task projection and status error formatting for MiniMax H3 responses.
      module MinimaxResponses
        private

        def validate_task_id(data)
          task_id = data[:task_id]
          raise_missing_task_id(data) if task_id.to_s.empty?
          return if Common.pollable_id?(task_id)

          raise MinimaxVideoError.new(
            "MiniMax API returned a task id from POST #{MinimaxGeometry::SUBMIT_PATH} that this bond cannot " \
            "poll back (\"#{task_id}\") — task ids must not contain dot segments (including \"%2e\" spellings), " \
            'empty segments, "?" or "#".', 502
          )
        end

        def raise_missing_task_id(data)
          msg = data.dig(:base_resp, :status_msg)
          suffix = msg.to_s.empty? ? '' : " #{msg}"
          raise MinimaxVideoError.new(
            "MiniMax API returned no task_id from POST #{MinimaxGeometry::SUBMIT_PATH}.#{suffix}", 502
          )
        end

        def assert_pollable_job_id(job_id)
          return if !job_id.to_s.empty? && Common.pollable_id?(job_id)

          raise MinimaxVideoError.new(
            %("#{job_id}" is not a valid MiniMax task id — pass the id exactly as generate() returned it ) \
            '(it must not contain dot segments, empty segments, "?" or "#").', 400
          )
        end

        def project_task(job_id, task)
          if !task.is_a?(Hash) || task[:id].to_s.empty?
            raise MinimaxVideoError.new(
              'MiniMax query endpoint returned no task object — the task id may be unknown, ' \
              'or older than the 7-day query window.', 502
            )
          end

          build_task_status(job_id, task)
        end

        def build_task_status(job_id, task)
          raw = task[:status] || ''
          state = MinimaxGeometry.map_state(raw)
          completed_at = MinimaxGeometry.iso_from_unix_seconds(task[:updated_at])
          status = { id: job_id, status: state, model: Common.non_empty(task[:model]),
                     createdAt: MinimaxGeometry.iso_from_unix_seconds(task[:created_at]),
                     completedAt: (%w[completed failed].include?(state) ? completed_at : nil) }.compact
          attach_task_outcome(status, state, raw, task)
          status
        end

        def attach_task_outcome(status, state, raw, task)
          if state == 'completed'
            status[:result] = completed_task_result(task)
          elsif state == 'failed'
            status[:error] = failed_task_error(raw, task[:error])
          end
        end

        def completed_task_result(task)
          url = task.dig(:content, :url)
          if url.to_s.empty?
            raise MinimaxVideoError.new('MiniMax API reported a succeeded task with no content.url.', 502)
          end

          dur = task[:duration].is_a?(Numeric) ? task[:duration] : nil
          { url:, mimeType: 'video/mp4', durationSeconds: dur }.compact
        end

        def failed_task_error(raw, err)
          code = task_error_code(raw, err)
          msg = task_error_message(raw, err)
          { type: Common.non_empty(code), message: msg }.compact
        end

        def task_error_code(raw, err)
          raw_code = err[:code] if err.is_a?(Hash)
          return raw_code.to_s unless raw_code.nil?

          'cancelled' if raw == 'cancelled'
        end

        def task_error_message(raw, err)
          return err[:message] if err.is_a?(Hash) && !err[:message].nil?

          raw == 'cancelled' ? 'The MiniMax video task was cancelled.' : 'MiniMax video generation failed.'
        end
      end

      # MiniMax H3 hosted V2 async video generation provider.
      class Minimax
        include MinimaxTransport
        include MinimaxResponses

        def initialize(**config)
          @config = config
        end

        def name = 'minimax'

        def generate(params)
          cfg = resolve_config
          model = params[:model].nil? ? cfg[:default_model] : params[:model]
          validate_model(model, cfg[:prompt_expansion_mode])
          data = call_json(cfg, MinimaxGeometry::SUBMIT_PATH, :post, build_body(params, model, cfg), has_body: true)
          validate_task_id(data)
          { id: data[:task_id], model: }
        end

        def get_status(job_id)
          cfg = resolve_config
          assert_pollable_job_id(job_id)
          encoded = job_id.split('/', -1).map { |seg| URI.encode_uri_component(seg) }.join('/')
          data = call_json(cfg, "/v2/query/video_generation/#{encoded}", :get, nil, has_body: false)
          project_task(job_id, data[:task])
        end

        private

        def validate_model(model, expansion)
          unless MinimaxGeometry::MODELS.include?(model)
            raise MinimaxVideoError.new(
              %("model" must be one of: #{MinimaxGeometry::MODELS.join(', ')} (got "#{model}").), 400
            )
          end

          return if expansion.nil? || model == 'MiniMax-H3-Max'

          raise MinimaxVideoError.new(
            'promptExpansionMode maps to extra.prompt_expansion_mode, which only MiniMax-H3-Max accepts ' \
            "(model is \"#{model}\").", 400
          )
        end

        def build_body(params, model, cfg)
          content = [{ type: 'text', text: params[:prompt] }]
          unless params[:image].nil?
            content << { type: 'image_url', image_url: { url: MinimaxGeometry.to_image_url(params[:image]) },
                         role: 'first_frame' }
          end
          body = { model:, content:, duration: resolve_duration(params, model),
                   resolution: resolve_resolution(params, model), ratio: resolve_ratio(params, model) }
          body[:extra] = { prompt_expansion_mode: cfg[:prompt_expansion_mode] } unless cfg[:prompt_expansion_mode].nil?
          body
        end

        def resolve_config
          api_key = @config.key?(:apiKey) ? @config[:apiKey] : ENV.fetch('MINIMAX_API_KEY', nil)
          if api_key.to_s.strip.empty?
            Molecule::Secrets.register_package('@molecule/api-ai-video-generation-minimax')
            raise Molecule::Secrets.config_not_configured_error('MINIMAX_API_KEY', 'MiniMax video generation')
          end

          build_config(api_key)
        end

        def build_config(api_key)
          default_url = MinimaxGeometry::DEFAULT_BASE_URL
          base = @config.key?(:baseUrl) ? @config[:baseUrl] : ENV.fetch('MINIMAX_BASE_URL', default_url)
          model = @config.key?(:defaultModel) ? @config[:defaultModel] : ENV.fetch('MINIMAX_VIDEO_MODEL', nil)
          { base_url: base.to_s.strip.sub(%r{/+\z}, ''), api_key:,
            default_model: Common.non_empty(model) || MinimaxGeometry::DEFAULT_MODEL,
            timeout_ms: @config.fetch(:timeoutMs, MinimaxGeometry::DEFAULT_TIMEOUT_MS),
            prompt_expansion_mode: @config[:promptExpansionMode] }
        end
      end
    end
  end
end
