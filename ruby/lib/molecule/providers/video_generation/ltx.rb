# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../http'
require_relative '../../secrets'
require_relative 'common'

module Molecule
  module Providers
    module VideoGeneration
      # Error raised when the LTX API refuses or fails a request.
      class LtxVideoError < VideoError; end

      # Parameter validation and job-id parsing for LTX V2 video API.
      module LtxValidation
        DEFAULT_BASE_URL = 'https://api.ltx.io'
        DEFAULT_MODEL = 'ltx-2-5-fast'
        DEFAULT_RESOLUTION = '1280x720'
        DEFAULT_TIMEOUT_MS = 120_000
        MODELS = %w[ltx-2-3-fast ltx-2-3-pro ltx-2-5-fast ltx-2-5-pro].freeze
        CAMERA_MOTIONS = %w[dolly_in dolly_out dolly_left dolly_right jib_up jib_down static focus_shift].freeze
        SUBMIT_ENDPOINTS = %w[text-to-video image-to-video].freeze
        JOB_ID_PREFIX = 'ltx'

        private

        def resolve_duration(params, model)
          val = params[:durationSeconds]
          return validate_duration(val) unless val.nil?
          return nil if model.start_with?('ltx-2-5')

          raise LtxVideoError.new(
            %("durationSeconds" is required for #{model} — only the ltx-2-5 tiers support ) \
            'automatic duration (duration: null).', 400
          )
        end

        def validate_duration(val)
          unless val.is_a?(Numeric) && val.finite?
            raise LtxVideoError.new(%("durationSeconds" must be a finite number of seconds (got #{val}).), 400)
          end

          [1, Common.js_round(val)].max
        end

        def resolve_resolution(params)
          raw = pick_resolution(params)
          return raw if /\A\d+x\d+\z/.match?(raw.to_s)

          raise LtxVideoError.new(%("resolution" must be a "WxH" string like "1920x1080" (got "#{raw}").), 400)
        end

        def pick_resolution(params)
          return params[:resolution] unless params[:resolution].nil?
          return DEFAULT_RESOLUTION if params[:width].nil? || params[:height].nil?

          "#{Common.js_num_str(params[:width])}x#{Common.js_num_str(params[:height])}"
        end

        def parse_job_id(job_id)
          parts = job_id.to_s.split('/', -1)
          prefix, endpoint, model = parts
          api_id = parts[3..]&.join('/').to_s
          validate_job_head(job_id, prefix, endpoint, model, api_id)
          validate_job_tail(job_id, api_id)
          [endpoint, model, api_id]
        end

        def validate_job_head(job_id, prefix, endpoint, model, api_id)
          return if prefix == JOB_ID_PREFIX && SUBMIT_ENDPOINTS.include?(endpoint) &&
                    MODELS.include?(model) && !api_id.empty?

          raise LtxVideoError.new(
            %("#{job_id}" is not an LTX job id — pass the id exactly as generate() returned it.), 400
          )
        end

        def validate_job_tail(job_id, api_id)
          return if Common.pollable_id?(api_id)

          raise LtxVideoError.new(
            %("#{job_id}" is not a valid LTX job id — the id tail must not contain dot segments ) \
            '(including "%2e" spellings), empty segments, "?" or "#".', 400
          )
        end
      end

      # HTTP JSON and pre-signed upload transport for LTX V2 video API.
      module LtxTransport
        private

        def resolve_image_uri(image, cfg)
          if image.is_a?(String) && image.encoding != Encoding::BINARY && %r{\A(https?://|ltx:)}i.match?(image.strip)
            return image.strip
          end

          upload_image_bytes(Common.to_bytes(image), cfg)
        end

        def upload_image_bytes(img, cfg)
          ticket = call_json(cfg, '/v1/upload', :post, nil, has_body: false)
          if ticket[:upload_url].to_s.empty? || ticket[:storage_uri].to_s.empty?
            raise LtxVideoError.new('LTX upload endpoint returned no upload_url/storage_uri.', 502)
          end

          put_upload(ticket[:upload_url], img, ticket[:required_headers], cfg[:timeout_ms])
          ticket[:storage_uri]
        end

        def put_upload(url, img, required_headers, timeout_ms)
          headers = (required_headers || {}).transform_keys(&:to_s).merge('Content-Type' => img[:mime_type])
          response = perform_put(url, img[:bytes], headers, timeout_ms)
          return if (200..299).cover?(response.fetch(:status))

          text = response[:data].to_s
          detail = text.length < 300 ? text : "HTTP #{response[:status]}"
          raise LtxVideoError.new("LTX file upload failed (#{response[:status]}): #{detail}", response[:status])
        end

        def perform_put(url, bytes, headers, timeout_ms)
          Molecule::HTTP.put(url, bytes, headers:, responseType: 'text', timeout: timeout_ms)
        rescue Molecule::HTTP::Error => e
          e.response || raise(LtxVideoError.new("LTX file upload to #{url} failed: #{e.message}", 0))
        rescue StandardError => e
          raise LtxVideoError.new("LTX file upload to #{url} failed: #{e.message}", 0)
        end

        def call_json(cfg, path, method, body, has_body: false)
          url = "#{cfg[:base_url]}#{path}"
          response = perform_json(url, cfg, method, body, has_body)
          raise_api_error(response) unless (200..299).cover?(response.fetch(:status))
          JSON.parse(response[:data].to_s, symbolize_names: true)
        rescue JSON::ParserError => e
          raise LtxVideoError.new(
            "LTX API error (502): 2xx response with a non-JSON body (HTTP #{response[:status]}): #{e.message}", 502
          )
        end

        def perform_json(url, cfg, method, body, has_body)
          headers = { 'authorization' => "Bearer #{cfg[:api_key]}" }
          headers['content-type'] = 'application/json' if has_body
          opts = { headers:, responseType: 'text', timeout: cfg[:timeout_ms] }
          return Molecule::HTTP.post(url, body, **opts) if method == :post

          Molecule::HTTP.get(url, **opts)
        rescue Molecule::HTTP::Error => e
          e.response || raise(LtxVideoError.new("LTX request to #{url} failed: #{e.message}", 0))
        rescue StandardError => e
          raise LtxVideoError.new("LTX request to #{url} failed: #{e.message}", 0)
        end

        def raise_api_error(response)
          status = response.fetch(:status)
          detail, code = parse_api_error(response[:data].to_s, status)
          raise LtxVideoError.new("LTX API error (#{status}): #{detail}", status, code)
        end

        def parse_api_error(text, status)
          parsed = JSON.parse(text, symbolize_names: true)
          extract_api_error(parsed, status)
        rescue JSON::ParserError
          [short_error_text(text, status), nil]
        end

        def extract_api_error(parsed, status)
          return ["HTTP #{status}", nil] unless parsed.is_a?(Hash)

          msg = parsed.dig(:error, :message) || parsed[:message]
          [msg.to_s.empty? ? "HTTP #{status}" : msg, Common.non_empty(parsed.dig(:error, :type))]
        end

        def short_error_text(text, status)
          !text.empty? && text.length < 300 ? text : "HTTP #{status}"
        end
      end

      # Response validation and job status projection for LTX V2 video API.
      module LtxResponses
        private

        def validate_submit_id(api_id, endpoint)
          raise LtxVideoError.new("LTX API returned no job id from POST /v2/#{endpoint}.", 502) if api_id.to_s.empty?

          return if Common.pollable_id?(api_id)

          raise LtxVideoError.new(
            "LTX API returned a job id from POST /v2/#{endpoint} that this bond cannot poll back " \
            "(\"#{api_id}\") — job ids must not contain dot segments (including \"%2e\" spellings), " \
            'empty segments, "?" or "#".', 502
          )
        end

        def project_status(job_id, model, data)
          raw = data[:status] || ''
          status = { id: job_id, status: raw, model:, createdAt: Common.non_empty(data[:created_at]),
                     completedAt: Common.non_empty(data[:completed_at]) }.compact
          attach_terminal_state(status, raw, data)
          status
        end

        def attach_terminal_state(status, raw, data)
          if raw == 'completed'
            status[:result] = completed_result(data)
          elsif raw == 'failed'
            status[:error] = { type: Common.non_empty(data.dig(:error, :type)),
                               message: data.dig(:error, :message) || 'LTX video generation failed.' }.compact
          elsif !%w[pending processing].include?(raw)
            raise %(LTX API reported an unrecognized job status "#{raw}" — the API may have changed.)
          end
        end

        def completed_result(data)
          url = data.dig(:result, :video_url)
          raise LtxVideoError.new('LTX API reported a completed job with no result.video_url.', 502) if url.to_s.empty?

          { url:, mimeType: 'video/mp4' }
        end
      end

      # LTX (Lightricks) hosted V2 async video generation provider.
      class Ltx
        include LtxValidation
        include LtxTransport
        include LtxResponses

        def initialize(**config)
          @config = config
        end

        def name = 'ltx'

        def generate(params)
          cfg = resolve_config
          model = params[:model].nil? ? cfg[:default_model] : params[:model]
          validate_model(model)
          endpoint = params[:image].nil? ? 'text-to-video' : 'image-to-video'
          data = call_json(cfg, "/v2/#{endpoint}", :post, build_body(params, model, cfg), has_body: true)
          validate_submit_id(data[:id], endpoint)
          { id: "#{JOB_ID_PREFIX}/#{endpoint}/#{model}/#{data[:id]}", model:,
            createdAt: Common.non_empty(data[:created_at]) }.compact
        end

        def get_status(job_id)
          cfg = resolve_config
          endpoint, model, api_id = parse_job_id(job_id)
          encoded = api_id.split('/', -1).map { |seg| URI.encode_uri_component(seg) }.join('/')
          data = call_json(cfg, "/v2/#{endpoint}/#{encoded}", :get, nil, has_body: false)
          project_status(job_id, model, data)
        end

        private

        def validate_model(model)
          return if MODELS.include?(model)

          raise LtxVideoError.new(%("model" must be one of: #{MODELS.join(', ')} (got "#{model}").), 400)
        end

        def build_body(params, model, cfg)
          body = { prompt: params[:prompt], model:, duration: resolve_duration(params, model),
                   resolution: resolve_resolution(params) }
          add_optional_fields(body, params)
          body[:image_uri] = resolve_image_uri(params[:image], cfg) unless params[:image].nil?
          body
        end

        def add_optional_fields(body, params)
          add_fps(body, params[:fps]) unless params[:fps].nil?
          body[:generate_audio] = params[:generateAudio] unless params[:generateAudio].nil?
          add_camera_motion(body, params[:cameraMotion])
        end

        def add_fps(body, fps)
          unless fps.is_a?(Numeric) && fps.finite?
            raise LtxVideoError.new(%("fps" must be a finite number (got #{fps}).), 400)
          end

          body[:fps] = Common.js_round(fps)
        end

        def add_camera_motion(body, motion)
          return if motion.nil?

          unless CAMERA_MOTIONS.include?(motion)
            raise LtxVideoError.new(
              %("cameraMotion" must be one of: #{CAMERA_MOTIONS.join(', ')} (got "#{motion}").), 400
            )
          end

          body[:camera_motion] = motion
        end

        def resolve_config
          api_key = @config.key?(:apiKey) ? @config[:apiKey] : ENV.fetch('LTXV_API_KEY', nil)
          if api_key.to_s.strip.empty?
            Molecule::Secrets.register_package('@molecule/api-ai-video-generation-ltx')
            raise Molecule::Secrets.config_not_configured_error('LTXV_API_KEY', 'LTX video generation')
          end

          build_config(api_key)
        end

        def build_config(api_key)
          base = @config.key?(:baseUrl) ? @config[:baseUrl] : ENV.fetch('LTX_BASE_URL', DEFAULT_BASE_URL)
          model = @config.key?(:defaultModel) ? @config[:defaultModel] : ENV.fetch('LTX_MODEL', nil)
          { base_url: base.to_s.strip.sub(%r{/+\z}, ''), api_key:,
            default_model: Common.non_empty(model) || DEFAULT_MODEL,
            timeout_ms: @config.fetch(:timeoutMs, DEFAULT_TIMEOUT_MS) }
        end
      end
    end
  end
end
