# frozen_string_literal: true

require_relative 'omni_model'
require_relative 'error'
require_relative '../media_service'
require 'base64'

module Molecule
  module Providers
    module Images
      # Formal multipart order matters for edits with several image parts.
      module OmniForm
        private

        def multipart(model, params, count, size)
          form = Media::Form.new
          form.add('model', model.name)
          form.add('prompt', params[:prompt])
          form.add('response_format', 'b64_json')
          form.add('n', count) if count
          form.add('size', size) if size
          form
        end

        def attach(form, field, content, filename)
          data = if content.encoding == Encoding::BINARY
                   content
                 else
                   Base64.decode64(content.sub(/\Adata:[^;,]+;base64,/,
                                               ''))
                 end
          mime = mime_type(data)
          extension = mime == 'jpeg' ? 'jpg' : mime
          form.add(field, data, filename: "#{filename}.#{extension}", type: "image/#{mime}")
        end

        def mime_type(data)
          return 'jpeg' if data.start_with?("\xFF\xD8\xFF".b)
          return 'webp' if data.start_with?('RIFF') && data.byteslice(8, 4) == 'WEBP'

          'png'
        end

        def controls(params, editing: false)
          values = {}
          format = params[:outputFormat]
          values[:output_format] = format if editing && !format.to_s.empty?
          values[:negative_prompt] = params[:negativePrompt] unless params[:negativePrompt].to_s.empty?
          values.merge!(sampling(params, editing))
        end

        def sampling(params, editing)
          values = {}
          values[:num_inference_steps] = params[:steps] unless params[:steps].nil?
          unless params[:guidanceScale].nil?
            values[editing ? :guidance_scale : :true_cfg_scale] = params[:guidanceScale]
          end
          values
        end

        def model_for(params)
          resolve_runtime_config
          raise ConfigNotConfiguredError, Omni::MISSING if @url.empty?

          OmniModel.new(params[:model] || @config[:defaultModel] || ENV.fetch('VLLM_OMNI_MODEL', nil) || OmniModel::QWEN)
        end

        def generation(model, params, count, size)
          { model: model.name, prompt: params[:prompt], n: count || 1, response_format: 'b64_json', size: }.compact
        end

        def headers(body)
          type = body.is_a?(Media::Form) ? body.content_type : 'application/json'
          headers = { 'content-type' => type }
          headers['authorization'] = "Bearer #{@key}" unless @key.empty?
          headers
        end

        def request_timeout = @config.fetch(:timeoutMs, 300_000)

        def run(action, model, body, seed = nil, format = nil)
          path = "/v1/images/#{action}"
          data = parse_response(call_api(path, body:))
          mime = %w[jpeg webp].include?(format) ? "image/#{format}" : 'image/png'
          { images: Array(data[:data]).map { |item| image(item, mime, seed) }, model: model.name }
        rescue ImageError
          raise
        rescue StandardError => e
          raise ImageError.new("vLLM-Omni request to #{@url}#{path} failed: #{e.message}", 0)
        end

        def parse_response(response)
          JSON.parse(response[:data], symbolize_names: true)
        rescue JSON::ParserError => e
          raise ImageError.new("vLLM-Omni Images API error (502): non-JSON body: #{e.message}", 502)
        end

        def image(item, mime, seed)
          row = item.slice(:url, :b64_json, :revised_prompt).reject { |_, value| value.to_s.empty? }
          row.transform_keys(b64_json: :base64, revised_prompt: :revisedPrompt).merge(mimeType: mime, seed:).compact
        end
      end

      # A self-hosted vLLM-Omni server supports both image API parameter conventions.
      class Omni < Media::Service
        include OmniForm

        PREFIX = 'VLLM_OMNI'
        URL = ''
        RETRY = [].freeze
        MISSING = 'VLLM_OMNI_BASE_URL is not set — vLLM-Omni image generation is disabled. vLLM-Omni server URL — ' \
                  'The base URL of your own vLLM-Omni server (started ' \
                  'with `vllm serve <model> --omni --port <port>`), ' \
                  'without the /v1 path. Get it at https://github.com/vllm-project/vllm-omni and add it to api/.env.'

        def initialize(**)
          super
          @url = @url.strip.sub(%r{/+\z}, '').delete_suffix('/v1')
        end

        def name = 'vllm-omni'

        def generate(params)
          model = model_for(params)
          body = generation(model, params, params[:n], model.size(params[:size]))
          run('generations', model, body)
        end

        def generate_image(params)
          model = model_for(params)
          model.validate(params)
          body = generation(model, params, params[:count], model.dimensions(params))
          body.merge!(controls(params)) unless model.minimax?
          body[:seed] = params[:seed] unless params[:seed].nil?
          run('generations', model, body, params[:seed])
        end

        def edit(params)
          model = model_for(params)
          items = [params.fetch(:image), *params[:images]]
          model.validate_edit(params, items.size)
          form = multipart(model, params, params[:n], model.size(params[:size]))
          items.each_with_index { |item, index| attach(form, 'image', item, "image-#{index}") }
          attach(form, 'mask_image', params[:mask], 'mask') if params[:mask]
          run('edits', model, form)
        end

        def image_to_image(params)
          model = model_for(params)
          model.validate(params, edit: true)
          form = multipart(model, params, params[:count], model.dimensions(params))
          edit_controls(form, model, params)
          form.add('seed', params[:seed]) unless params[:seed].nil?
          attach(form, 'image', params[:image], 'image')
          run('edits', model, form, params[:seed], params[:outputFormat])
        end

        private

        def resolve_runtime_config
          raw_url = @config[:baseUrl].nil? ? ENV.fetch('VLLM_OMNI_BASE_URL', '') : @config[:baseUrl].to_s
          @url = raw_url.strip.sub(%r{/+\z}, '').delete_suffix('/v1')
          raw_key = @config[:apiKey].nil? ? ENV.fetch('VLLM_OMNI_API_KEY', '') : @config[:apiKey].to_s
          @key = raw_key.strip
        end

        def edit_controls(form, model, params)
          controls(params, editing: true).each { |key, value| form.add(key, value) } unless model.minimax?
        end

        def failed(response)
          detail, code = error_detail(response[:data])
          status = response.fetch(:status)
          detail = "HTTP #{status}" if detail.to_s.empty?
          detail = detail.gsub(@key, '[redacted]') unless @key.empty?
          raise ImageError.new("vLLM-Omni Images API error (#{status}): #{detail}", status, code)
        end

        def error_detail(text)
          payload = JSON.parse(text, symbolize_names: true)
          return unless payload.is_a?(Hash)

          extract_detail(payload)
        rescue JSON::ParserError
          [text] if text.length < 300
        end

        def extract_detail(payload)
          err = payload[:error].is_a?(Hash) ? payload[:error] : {}
          fallback = payload[:detail] if payload[:detail].is_a?(String)
          [err[:message] || payload[:message] || fallback, err[:code] || err[:type]]
        end
      end
    end
  end
end
