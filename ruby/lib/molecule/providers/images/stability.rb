# frozen_string_literal: true

require 'base64'
require_relative '../media_service'

module Molecule
  module Providers
    module Images
      # Translate dimensions to supported aspect ratios only on Core and Ultra.
      module StabilityFields
        SD3 = %w[sd3.5-large sd3.5-large-turbo sd3.5-medium sd3-large sd3-large-turbo sd3-medium].freeze
        RATIOS = %w[1:1 16:9 9:16 21:9 9:21 2:3 3:2 4:5 5:4].freeze

        private

        def generate_form(form, params, model, index)
          form.add('prompt', params[:prompt])
          negative(form, params)
          form.add('model', model) if SD3.include?(model)
          dimensions(form, params, model)
          form.add('seed', params[:seed] + index) if params.key?(:seed)
          form.add('cfg_scale', params[:guidanceScale]) if params.key?(:guidanceScale)
          style(form, params, model)
        end

        def style(form, params, model)
          if SD3.include?(model)
            form.add('steps', params[:steps]) if params.key?(:steps)
          elsif present?(params[:stylePreset])
            form.add('style_preset', params[:stylePreset])
          end
        end

        def input_form(form, params, model, index)
          form.add('prompt', params[:prompt])
          form.add('mode', 'image-to-image')
          attach(form, params[:image])
          form.add('model', model) if SD3.include?(model)
          form.add('strength', params[:strength]) if params.key?(:strength)
          negative(form, params)
          form.add('seed', params[:seed] + index) if params.key?(:seed)
        end

        def negative(form, params)
          form.add('negative_prompt', params[:negativePrompt]) if present?(params[:negativePrompt])
        end

        def attach(form, image)
          data = image.encoding == Encoding::BINARY ? image : Base64.decode64(image)
          form.add('image', data, filename: 'image.png')
        end

        def present?(value) = value && value != '' && value != 0

        def dimensions(form, params, model)
          return form.add('aspect_ratio', params[:aspectRatio]) if present?(params[:aspectRatio])
          return unless sized?(params)
          return pixel_size(form, params) unless %w[ultra core].include?(model)

          ratio = (params[:width] || 1024).to_f / (params[:height] || 1024)
          form.add('aspect_ratio', closest(ratio))
        end

        def sized?(params) = present?(params[:width]) || present?(params[:height])

        def pixel_size(form, params)
          %i[width height].each { |key| form.add(key, params[key]) if present?(params[key]) }
        end

        def closest(ratio)
          RATIOS.min_by do |key|
            width, height = key.split(':').map(&:to_f)
            (ratio - (width / height)).abs
          end
        end
      end

      # Stability SD3, Core, Ultra, image-to-image and conservative upscaling.
      class Stability < Media::Service
        include StabilityFields

        PREFIX = 'STABILITY'
        URL = 'https://api.stability.ai'
        RETRY = [429, 500, 502, 503, 529].freeze

        def initialize(**)
          super
          raise 'Stability AI API key is required. Set STABILITY_API_KEY or pass apiKey in config.' if @key.empty?
        end

        def name = 'stability'

        def generate(params)
          model = model_for(params)
          path = %w[core ultra].include?(model) ? model : 'sd3'
          batch(params, model, "generate/#{path}") { |form, index| generate_form(form, params, model, index) }
        end

        def image_to_image(params)
          model = model_for(params)
          batch(params, model, 'generate/sd3') { |form, index| input_form(form, params, model, index) }
        end

        def upscale(params)
          batch(params.merge(count: 1), 'upscale-conservative', 'upscale/conservative') do |form|
            attach(form, params[:image])
            form.add('prompt', params[:prompt]) if present?(params[:prompt])
            pixel_size(form, params)
          end
        end

        private

        def model_for(params) = params[:model] || @config[:defaultModel] || 'sd3.5-large'
        def retries = @config.fetch(:maxRetries, 3)

        def retry_delay(delay, attempt)
          value = Float(delay, exception: false)
          value ? [0, value].max : [2**attempt, 30].min
        end

        def headers(body)
          { 'authorization' => "Bearer #{@key}", 'accept' => 'application/json', 'content-type' => body.content_type }
        end

        def batch(params, model, path)
          format = params.fetch(:outputFormat, 'png')
          images = params.fetch(:count, 1).times.map do |index|
            form = Media::Form.new
            yield form, index
            form.add('output_format', format)
            parse(call_api("/v2beta/stable-image/#{path}", body: form), format)
          end
          { images:, model: }
        end

        def parse(response, format)
          headers = response.fetch(:headers)
          type = "image/#{format}"
          if headers['content-type'].to_s.include?('application/json')
            return decode(JSON.parse(response[:data], symbolize_names: true), type)
          end

          seed = headers['x-seed']
          { data: response[:data].b, mimeType: type, seed: seed&.to_i }.compact
        end

        def decode(payload, type)
          image = payload[:image]
          raise 'Stability AI returned an unexpected response format.' if image.to_s.empty?

          { data: Base64.decode64(image), mimeType: type, base64: image, seed: payload[:seed] }.compact
        end

        def failed(response)
          detail = error_detail(response[:data]) || response[:statusText]
          raise "Stability AI API error (#{response[:status]}): #{detail.to_s.gsub(@key, '[redacted]')}"
        end

        def error_detail(text)
          payload = JSON.parse(text)
          payload['message'] || payload['name'] if payload.is_a?(Hash)
        rescue JSON::ParserError
          nil
        end
      end
    end
  end
end
