# frozen_string_literal: true

require_relative 'service'

module Molecule
  module Providers
    module Translations
      # Preserve caller markup and shield protected strings from translation.
      class DeepL < Service
        PREFIX = 'DEEPL'
        LABEL = 'DeepL'
        RETRIES = 3

        def name = 'deepl'

        def get_supported_languages(type = nil)
          url = URI.join(@url, '/v2/languages')
          url.query = URI.encode_www_form(type:) if type && !type.empty?
          rows = JSON.parse(request('languages', url.to_s), symbolize_names: true)
          rows.map do |lang|
            lang.slice(:language, :name, :supports_formality).transform_keys(supports_formality: :supportsFormality)
          end
        end

        def usage
          data = JSON.parse(request('usage', "#{@url}/v2/usage"), symbolize_names: true)
          { characterCount: data[:character_count], characterLimit: data[:character_limit] }
        end
        alias get_usage usage

        private

        def default_url = @key.end_with?(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com'
        def headers = { 'authorization' => "DeepL-Auth-Key #{@key}" }
        def detail_for(data) = data[:message]
        def retryable?(response) = [429, 500, 502, 503, 504, 529].include?(response[:status])
        def batches(texts) = texts.each_slice(50)

        def delay(response, attempt)
          value = response.dig(:headers, 'retry-after')
          value.to_s.empty? ? 2**attempt : value.to_i.clamp(0, 60)
        end

        def translate_batch(_batch, masks, params)
          body = { text: masks.map(&:text), target_lang: params[:targetLang] }
          body.merge!(options(params))
          text = request('translate', "#{@url}/v2/translate", body)
          rows = JSON.parse(text, symbolize_names: true).fetch(:translations)
          rows.map.with_index do |row, index|
            { text: masks.fetch(index).restore(row.fetch(:text)),
              detectedSourceLang: row[:detected_source_language] }.compact
          end
        end

        def options(params)
          fields = { source_lang: params[:sourceLang], glossary_id: params[:glossaryId],
                     tag_handling: params[:tagHandling], context: params[:context] }
          fields.delete_if { |_, value| value.to_s.empty? }
          fields[:preserve_formatting] = params[:preserveFormatting] if params.key?(:preserveFormatting)
          protection(fields, params)
          fields.merge(style(params))
        end

        def protection(fields, params)
          return if Array(params[:protect]).empty?

          fields.merge!(tag_handling: params[:tagHandling] || 'xml',
                        ignore_tags: ['x'])
        end

        def style(params)
          formality = params[:formality] || @config[:defaultFormality] || 'default'
          model = params[:modelType] || @config[:defaultModelType] || 'latency_optimized'
          fields = {}
          fields[:formality] = formality unless formality == 'default'
          fields[:model_type] = model unless model == 'latency_optimized'
          fields
        end
      end
    end
  end
end
