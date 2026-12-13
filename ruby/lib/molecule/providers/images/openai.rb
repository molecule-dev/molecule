# frozen_string_literal: true

require 'base64'
require_relative '../media_service'

module Molecule
  module Providers
    module Images
      # Keep the requested image dimensions for edits. Normalize only generation sizes.
      class OpenAI < Media::Service
        LABEL = 'OpenAI Images'
        PREFIX = 'OPENAI'
        URL = 'https://api.openai.com'
        ERROR_FIELD = 'error'
        RETRY = [429, 503, 529].freeze

        def name = 'openai'

        def generate(params)
          model = model_for(params)
          size = normalize(params[:size] || @config[:defaultSize] || '1024x1024', model)
          body = { model:, prompt: params[:prompt], n: params[:n] || 1, size: }
          quality = quality_for(params)
          body[:quality] = quality unless quality.to_s.empty?
          body.merge!(response_format(model, params[:responseFormat]))
          images('/v1/images/generations', body, model)
        end

        def edit(params)
          model = model_for(params)
          form = edit_form(params, model)
          upload(form, 'image', params.fetch(:image))
          upload(form, 'mask', params[:mask]) if params[:mask] && params[:mask] != ''
          images('/v1/images/edits', form, model)
        end

        private

        def quality_for(params) = params[:quality].to_s.empty? ? @config[:defaultQuality] : params[:quality]

        def edit_form(params, model)
          form = Media::Form.new
          form.add('model', model)
          form.add('prompt', params.fetch(:prompt))
          form.add('n', params[:n]) if params.key?(:n)
          form.add('size', params[:size]) unless params[:size].to_s.empty?
          form
        end

        def model_for(params) = params[:model] || @config[:defaultModel] || 'gpt-image-1'

        def headers(body)
          type = body.is_a?(Media::Form) ? body.content_type : 'application/json'
          { 'authorization' => "Bearer #{@key}", 'content-type' => type }
        end

        def upload(form, key, value)
          bytes = value.encoding == Encoding::BINARY ? value : Base64.decode64(value)
          form.add(key, bytes, filename: "#{key}.png", type: 'image/png')
        end

        def response_format(model, format)
          return { output_format: 'png' } if model.start_with?('gpt-image')

          format == 'base64' ? { response_format: 'b64_json' } : {}
        end

        def normalize(size, model)
          return size unless model.start_with?('gpt-image', 'dall-e-3')
          return size if model.start_with?('gpt-image') && size == 'auto'

          aspect(size, model.start_with?('gpt-image') ? 1536 : 1792)
        end

        def aspect(size, side)
          width, height = size.split('x').map { |value| Float(value, exception: false) }
          return '1024x1024' if width.to_f.zero? || height.to_f.zero? || width == height

          width > height ? "#{side}x1024" : "1024x#{side}"
        end

        def images(path, body, model)
          result = JSON.parse(call_api(path, body:)[:data], symbolize_names: true)
          images = result.fetch(:data).map do |row|
            row.slice(:url, :b64_json, :revised_prompt).reject { |_, value| value.to_s.empty? }
               .transform_keys(b64_json: :base64, revised_prompt: :revisedPrompt)
          end
          { images:, model: }
        end
      end
    end
  end
end
