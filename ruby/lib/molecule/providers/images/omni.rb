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
          values[:num_inference_steps] = params[:steps] if params.key?(:steps)
          values[editing ? :guidance_scale : :true_cfg_scale] = params[:guidanceScale] if params.key?(:guidanceScale)
          values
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
          body[:seed] = params[:seed] if params.key?(:seed)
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
          form.add('seed', params[:seed]) if params.key?(:seed)
          attach(form, 'image', params[:image], 'image')
          run('edits', model, form, params[:seed], params[:outputFormat])
        end

        private

        def edit_controls(form, model, params)
          return if model.minimax?

          controls(params, editing: true).each { |key, value| form.add(key, value) }
        end

        def model_for(params)
          raise MISSING if @url.empty?

          OmniModel.new(params[:model] || @config[:defaultModel] || ENV['VLLM_OMNI_MODEL'] || OmniModel::QWEN)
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
          response = call_api("/v1/images/#{action}", body:)
          data = JSON.parse(response[:data], symbolize_names: true)
          mime = %w[jpeg webp].include?(format) ? "image/#{format}" : 'image/png'
          images = Array(data[:data]).map { |item| image(item, mime, seed) }
          { images:, model: model.name }
        end

        def image(item, mime, seed)
          row = item.slice(:url, :b64_json, :revised_prompt).reject { |_, value| value.to_s.empty? }
          row.transform_keys(b64_json: :base64, revised_prompt: :revisedPrompt).merge(mimeType: mime, seed:).compact
        end

        def failed(response)
          detail, code = error_detail(response[:data])
          status = response.fetch(:status)
          detail = "HTTP #{status}" if detail.to_s.empty?
          detail = detail.gsub(@key, '[redacted]') unless @key.empty?
          raise ImageError.new("vLLM-Omni Images API error (#{status}): #{detail}", status, code)
        end

        def structured_error(value) = value.is_a?(Hash) ? value : {}
        def detail_string(detail) = (detail if detail.is_a?(String))

        def error_detail(text)
          payload = JSON.parse(text, symbolize_names: true)
          return unless payload.is_a?(Hash)

          error = structured_error(payload[:error])
          fallback = detail_string(payload[:detail])
          [error[:message] || payload[:message] || fallback, error[:code] || error[:type]]
        rescue JSON::ParserError
          [text] if text.length < 300
        end
      end
    end
  end
end
