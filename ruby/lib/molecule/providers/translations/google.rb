# frozen_string_literal: true

require_relative 'service'

module Molecule
  module Providers
    module Translations
      # Google Cloud Translation v2 counts UTF-16 code units before entity escaping.
      class Google < Service
        PREFIX = 'GOOGLE_TRANSLATE'
        LABEL = 'Google Translate'
        RETRIES = 5

        def initialize(**)
          super
          @characters = 0
          @lock = Mutex.new
          @path = URI.join(@url, '/language/translate/v2').to_s
        end

        def name = 'google'

        def get_supported_languages(_type = nil)
          text = request('languages', "#{@path}/languages?target=en")
          JSON.parse(text, symbolize_names: true).fetch(:data).fetch(:languages).map do |item|
            { language: item[:language], name: item[:name] || item[:language] }
          end
        end

        def usage = { characterCount: @lock.synchronize { @characters }, characterLimit: Float::INFINITY }
        alias get_usage usage

        private

        def default_url = 'https://translation.googleapis.com'
        def headers = { 'x-goog-api-key' => @key }
        def delay(_response, attempt) = 2**attempt
        def detail_for(data) = (data[:error][:message] if data[:error].is_a?(Hash))

        def retryable?(response)
          [429, 500, 502, 503, 504].include?(response[:status]) ||
            (response[:status] == 403 && /rate ?limit/i.match?(response[:data]))
        end

        def length(text) = text.encode('UTF-16LE').bytesize / 2

        def batches(texts)
          chars = 0
          texts.each_with_object([]) do |text, list|
            size = length(text)
            if list.empty? || list.last.length >= 128 || chars + size > 25_000
              list << []
              chars = 0
            end
            list.last << text
            chars += size
          end
        end

        def translate_batch(batch, masks, params)
          body = { q: masks.map(&:text), target: params.fetch(:targetLang), format: 'html' }
          body[:source] = params[:sourceLang] unless params[:sourceLang].to_s.empty?
          text = request('translate', @path, body)
          @lock.synchronize { @characters += batch.sum { |item| length(item) } }
          project(text, masks, params)
        end

        def project(text, masks, params)
          rows = JSON.parse(text, symbolize_names: true).fetch(:data).fetch(:translations)
          rows.map.with_index do |row, index|
            { text: masks.fetch(index).restore(row.fetch(:translatedText)),
              detectedSourceLang: row[:detectedSourceLanguage] || params[:sourceLang] || '' }
          end
        end
      end
    end
  end
end
