# frozen_string_literal: true

require 'digest'
require 'json'
require 'uri'
require_relative '../../http'
require_relative '../../secrets'
require_relative '../media_service'
require_relative 'common'

module Molecule
  module Providers
    module VideoGeneration
      # Error raised when a Kandinsky vLLM-Omni request or validation fails.
      class KandinskyVideoError < VideoError; end

      # Kandinsky 6.0 geometry snapping, distilled defaults, status and error mapping.
      module KandinskyMath
        LITE_DISTILL_MODEL = 'kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers'
        DEFAULT_SIZE = '864x480'
        FPS = 24
        DISTILL_STEPS = 10
        DISTILL_GUIDANCE_SCALE = 1.0
        DIMENSION_MULTIPLE = 16
        STATUS_MAP = { 'queued' => 'pending', 'pending' => 'pending',
                       'in_progress' => 'processing', 'processing' => 'processing',
                       'completed' => 'completed', 'failed' => 'failed' }.freeze

        module_function

        def distilled?(model) = /-distill/i.match?(model)

        def dimension(value)
          [DIMENSION_MULTIPLE, Common.js_round(value.to_f / DIMENSION_MULTIPLE) * DIMENSION_MULTIPLE].max
        end

        def frames_for_duration(duration_seconds, fps)
          rate = fps.positive? ? fps : FPS
          product = duration_seconds.to_f * rate
          unless product.finite?
            raise "Kandinsky clips need a finite frame count — #{duration_seconds} s at #{rate} fps overflows it."
          end

          target = [1, Common.js_round(product)].max
          1 + (4 * [0, Common.js_round((target - 1) / 4.0)].max)
        end

        def safe_code(value, key = nil)
          code = value.is_a?(String) || value.is_a?(Numeric) ? value.to_s : ''
          valid = code == code.strip && /\A[a-zA-Z0-9_.:-]{1,50}\z/.match?(code)
          valid && (key.to_s.empty? || !code.include?(key)) ? code : nil
        end

        def map_status(raw)
          STATUS_MAP.fetch(raw) do
            raise KandinskyVideoError.new('Kandinsky returned an unrecognized job status.', 502)
          end
        end

        def to_iso(value)
          return Common.iso_from_unix(value) if value.is_a?(Numeric)

          value.is_a?(String) && !value.strip.empty? ? value : nil
        end
      end

      # Parameter validation and multipart form assembly for Kandinsky vLLM-Omni.
      module KandinskyForm
        NUMERIC_FIELDS = %i[durationSeconds fps seed steps guidanceScale width height].freeze

        private

        def validate_params(params, distilled)
          NUMERIC_FIELDS.each { |field| check_finite_field(field, params[field]) }
          return unless distilled && !params[:guidanceScale].nil? && params[:guidanceScale] != 1

          raise KandinskyVideoError.new('Kandinsky distilled models require guidanceScale 1.', 400)
        end

        def check_finite_field(field, val)
          return if val.nil? || (val.is_a?(Numeric) && val.finite?)

          raise KandinskyVideoError.new(%("#{field}" must be a finite number (got #{val}).), 400)
        end

        def build_form(params, model, distilled)
          form = Media::Form.new
          form.add('model', model)
          form.add('prompt', params[:prompt])
          form.add('size', resolve_size(params))
          add_diffusion_fields(form, params, distilled)
          add_media_fields(form, params)
          form
        end

        def add_diffusion_fields(form, params, distilled)
          form.add('negative_prompt', params[:negativePrompt]) unless params[:negativePrompt].to_s.empty?
          form.add('fps', Common.js_num_str(params[:fps])) unless params[:fps].nil?
          add_frames_field(form, params)
          add_sampling_fields(form, params, distilled)
        end

        def add_frames_field(form, params)
          return if params[:durationSeconds].nil?

          fps = params[:fps].nil? ? KandinskyMath::FPS : params[:fps]
          form.add('num_frames', KandinskyMath.frames_for_duration(params[:durationSeconds], fps).to_s)
        end

        def add_sampling_fields(form, params, distilled)
          steps = resolve_default(params[:steps], KandinskyMath::DISTILL_STEPS, distilled)
          guidance = resolve_default(params[:guidanceScale], KandinskyMath::DISTILL_GUIDANCE_SCALE, distilled)
          form.add('num_inference_steps', Common.js_num_str(steps)) unless steps.nil?
          form.add('guidance_scale', Common.js_num_str(guidance)) unless guidance.nil?
          form.add('seed', Common.js_num_str(params[:seed])) unless params[:seed].nil?
        end

        def resolve_default(value, fallback, enabled)
          return value unless value.nil?

          fallback if enabled
        end

        def add_media_fields(form, params)
          form.add('sample_audio', params[:generateAudio].to_s) unless params[:generateAudio].nil?
          return if params[:image].nil?

          img = Common.to_bytes(params[:image])
          form.add('input_reference', img[:bytes], filename: "first-frame.#{Common.extension_for(img[:mime_type])}",
                                                   type: img[:mime_type])
        end

        def resolve_size(params)
          return params[:resolution] unless params[:resolution].to_s.empty?
          return KandinskyMath::DEFAULT_SIZE if params[:width].nil? && params[:height].nil?

          snapped_size(params[:width] || 864, params[:height] || 480)
        end

        def snapped_size(width, height)
          "#{KandinskyMath.dimension(width)}x#{KandinskyMath.dimension(height)}"
        end
      end

      # HTTP transport and error parsing for Kandinsky vLLM-Omni Videos API.
      module KandinskyTransport
        include KandinskyForm

        private

        def call_json(cfg, path, method, form = nil)
          response = send_request(cfg, path, method, form)
          data = JSON.parse(response[:data].to_s, symbolize_names: true)
          raise JSON::ParserError unless data.is_a?(Hash)

          data
        rescue JSON::ParserError
          raise KandinskyVideoError.new(
            "Kandinsky returned an invalid response body (HTTP #{response[:status]}).", 502
          )
        end

        def send_request(cfg, path, method, form = nil)
          response = perform_http(cfg, path, method, form)
          return response if (200..299).cover?(response.fetch(:status))

          raise_http_error(response, cfg[:api_key])
        end

        def perform_http(cfg, path, method, form)
          opts = { headers: request_headers(cfg, form), redirect: 'manual',
                   responseType: 'text', timeout: cfg[:timeout_ms] }
          return Molecule::HTTP.post("#{cfg[:base_url]}#{path}", form.encode, **opts) if method == :post

          Molecule::HTTP.get("#{cfg[:base_url]}#{path}", **opts)
        rescue Molecule::HTTP::Error => e
          e.response || raise(KandinskyVideoError.new('Kandinsky request failed.', 0))
        rescue StandardError
          raise KandinskyVideoError.new('Kandinsky request failed.', 0)
        end

        def request_headers(cfg, form)
          headers = {}
          headers['authorization'] = "Bearer #{cfg[:api_key]}" unless cfg[:api_key].to_s.empty?
          headers['content-type'] = form.content_type if form
          headers
        end

        def raise_http_error(response, key)
          status = response.fetch(:status)
          code = parse_error_code(response[:data].to_s, key)
          raise KandinskyVideoError.new("Kandinsky returned HTTP #{status}.", status, code)
        end

        def parse_error_code(text, key)
          parsed = JSON.parse(text, symbolize_names: true)
          err = parsed[:error] if parsed.is_a?(Hash)
          return nil unless err.is_a?(Hash)

          KandinskyMath.safe_code(err[:code].nil? ? err[:type] : err[:code], key)
        rescue JSON::ParserError
          nil
        end
      end

      # Kandinsky 6.0 video generation provider over self-hosted vLLM-Omni Videos API.
      class Kandinsky
        include KandinskyTransport

        DEFAULT_TIMEOUT_MS = 300_000
        CONTENT_CACHE_MAX = 8

        def initialize(**config)
          @config = config
          @content_cache = {}
          @cache_mutex = Mutex.new
        end

        def name = 'kandinsky'

        def generate(params)
          cfg = resolve_config
          model = params[:model].nil? ? cfg[:default_model] : params[:model]
          distilled = KandinskyMath.distilled?(model)
          validate_params(params, distilled)
          data = call_json(cfg, '/v1/videos', :post, build_form(params, model, distilled))
          validate_submit_id(data[:id])
          { id: data[:id], model:, createdAt: KandinskyMath.to_iso(data[:created_at]) }.compact
        end

        def get_status(job_id)
          raise KandinskyVideoError.new('Invalid Kandinsky job id.', 400) unless Common.pollable_id?(job_id)

          cfg = resolve_config
          data = call_json(cfg, "/v1/videos/#{URI.encode_uri_component(job_id)}", :get)
          build_status(cfg, job_id, data)
        end

        private

        def validate_submit_id(job_id)
          if job_id.to_s.empty?
            raise KandinskyVideoError.new('Kandinsky server returned no job id from POST /v1/videos.', 502)
          end

          return if Common.pollable_id?(job_id)

          raise KandinskyVideoError.new('Kandinsky server returned an invalid job id from POST /v1/videos.', 502)
        end

        def build_status(cfg, job_id, data)
          status = KandinskyMath.map_status(data[:status] || '')
          res = base_status(job_id, status, data)
          res[:result] = completed_result(cfg, job_id, data) if status == 'completed'
          res[:error] = failed_error(cfg, data) if status == 'failed'
          res
        end

        def base_status(job_id, status, data)
          { id: data[:id].nil? ? job_id : data[:id], status:,
            model: data[:model], createdAt: KandinskyMath.to_iso(data[:created_at]),
            completedAt: KandinskyMath.to_iso(data[:completed_at]) }.compact
        end

        def completed_result(cfg, job_id, data)
          delivered = if cfg[:api_key].to_s.empty?
                        { url: "#{cfg[:base_url]}/v1/videos/#{URI.encode_uri_component(job_id)}/content" }
                      else
                        { data: download_content_once(cfg, job_id) }
                      end
          delivered.merge(mimeType: data[:media_type] || 'video/mp4',
                          expiresAt: KandinskyMath.to_iso(data[:expires_at]),
                          durationSeconds: data[:duration_s]).compact
        end

        def failed_error(cfg, data)
          code = KandinskyMath.safe_code(data.dig(:error, :code), cfg[:api_key])
          { type: code, message: 'Kandinsky video generation failed.' }.compact
        end

        def download_content_once(cfg, job_id)
          key = JSON.generate([cfg[:base_url], job_id, Digest::SHA256.hexdigest(cfg[:api_key].to_s)])
          cached = @cache_mutex.synchronize { @content_cache[key] }
          return cached if cached

          bytes = send_request(cfg, "/v1/videos/#{URI.encode_uri_component(job_id)}/content", :get)[:data].to_s.b
          store_cached(key, bytes)
        end

        def store_cached(key, bytes)
          @cache_mutex.synchronize do
            @content_cache.delete(@content_cache.keys.first) if @content_cache.size >= CONTENT_CACHE_MAX
            @content_cache[key] = bytes
          end
        end

        def resolve_config
          raw_base = @config.key?(:baseUrl) ? @config[:baseUrl] : ENV.fetch('KANDINSKY_BASE_URL', nil)
          if raw_base.to_s.strip.empty?
            Molecule::Secrets.register_package('@molecule/api-ai-video-generation-kandinsky')
            raise Molecule::Secrets.config_not_configured_error('KANDINSKY_BASE_URL', 'Kandinsky video generation')
          end

          build_config(raw_base)
        end

        def build_config(raw_base)
          api_key = @config.key?(:apiKey) ? @config[:apiKey] : Common.non_empty(ENV.fetch('KANDINSKY_API_KEY', nil))
          model = @config.key?(:defaultModel) ? @config[:defaultModel] : ENV.fetch('KANDINSKY_MODEL', nil)
          { base_url: raw_base.strip.sub(%r{/+\z}, '').delete_suffix('/v1'), api_key:,
            default_model: Common.non_empty(model) || KandinskyMath::LITE_DISTILL_MODEL,
            timeout_ms: @config.fetch(:timeoutMs, DEFAULT_TIMEOUT_MS) }
        end
      end
    end
  end
end
