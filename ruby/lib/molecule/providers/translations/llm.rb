# frozen_string_literal: true

require 'json'
require_relative 'numbered_mask'

module Molecule
  module Providers
    module Translations
      # Read localized names and the instructions generated from the TypeScript catalog.
      module Prompt
        DATA = JSON.parse(File.read(File.expand_path('../../../../data/translation.json', __dir__)), freeze: true)
        NAMES = DATA.fetch('names')

        def get_supported_languages(_type = nil)
          NAMES.map { |language, name| { language:, name: } }
        end

        def language_name(code)
          return code unless /\A[a-z]{2,3}(?:-[a-z0-9]{2,8})*\z/i.match?(code)

          canonical = code.split('-').map.with_index { |part, i| i.zero? ? part.downcase : part.upcase }.join('-')
          NAMES.fetch(canonical) { display_name(code) }
        end

        def heading(params)
          target = params.fetch(:targetLang)
          source = params[:sourceLang].to_s
          from = source.empty? ? 'the source language (detect it)' : language_name(source)
          "You are a professional software localizer. Translate every string from #{from} " \
            "into #{language_name(target)} (language code \"#{target}\")."
        end

        def system_prompt(params)
          lines = [heading(params), *DATA.fetch('rules')]
          lines << "Context about these texts: #{params[:context]}" unless params[:context].to_s.empty?
          lines << @config[:instructions] unless @config[:instructions].to_s.empty?
          lines.join("\n")
        end

        def parse_translations(answer, expected)
          payload = answer[/\{.*\}/m]
          return unless payload

          list = JSON.parse(payload)['translations']
          list if list.is_a?(Array) && list.length == expected && list.all?(String)
        rescue JSON::ParserError
          nil
        end

        private

        def display_name(code)
          require_relative '../../i18n/icu'
          icu = Molecule::I18n::ICU
          icu.render { |*args| icu.uloc_getDisplayName(code, 'en', *args) }
        end
      end

      # Retry only failed items, narrowing the batch before a final single-string attempt.
      class Llm
        include Prompt

        # Keep the originating AI localization key on translation errors.
        class ModelError < StandardError
          attr_reader :error_key

          def initialize(event)
            @error_key = event[:errorKey]
            super("Translation model error: #{event[:message]}")
          end
        end

        def initialize(**config)
          @config = config
          @characters = 0
          @lock = Mutex.new
        end

        def name = 'llm'
        def usage = { characterCount: @lock.synchronize { @characters }, characterLimit: Float::INFINITY }
        alias get_usage usage

        def translate(params)
          texts = Array(params.fetch(:text))
          items = texts.map { |text| NumberedMask.new(text, params[:protect]) }
          result = Array.new(items.size)
          items.each_index.each_slice(batch_size) do |indices|
            translate_indices(indices, items, result, params)
          end
          @lock.synchronize { @characters += length(texts.join) }
          format_translations(result, params)
        end

        private

        def batch_size = [@config.fetch(:batchSize, 40), 1].max

        def format_translations(result, params)
          { translations: result.map { |text| { text:, detectedSourceLang: params[:sourceLang] || '' } } }
        end

        def length(value) = value.encode('UTF-16LE').bytesize / 2

        def translate_indices(indices, items, result, params)
          input = indices.map { |i| items[i].text }
          answer = parse_translations(ask(input, params), indices.size)
          failed = apply(indices, answer, items, result)
          return if failed.empty?
          return retry_last(failed.first, items, result, params) if indices.one?

          split_retry(failed, items, result, params)
        end

        def split_retry(failed, items, result, params)
          failed.each_slice((failed.size + 1) / 2) { |part| translate_indices(part, items, result, params) }
        end

        def apply(indices, answer, items, result)
          indices.filter_map.with_index do |i, position|
            text = answer&.at(position)
            result[i] = items[i].restore(text) if text
            i unless text && items[i].intact?(text)
          end
        end

        def retry_last(index, items, result, params)
          item = items.fetch(index)
          answer = parse_translations(ask([item.text], params), 1)
          result[index] = item.restore(answer.first) if answer
          result[index] ||= item.text
        end

        def provider
          return @config[:ai] if @config[:ai]

          require_relative '../../interfaces/ai'
          Molecule::Ai.require_provider
        end

        def request(strings, params)
          messages = [{ role: 'user', content: JSON.generate(strings:) }]
          @config.slice(:temperature, :model).merge(system: system_prompt(params), messages:,
                                                    maxTokens: [1024, length(strings.join) * 4].max)
        end

        def ask(strings, params)
          options = request(strings, params)
          answer = +''
          provider.chat(**options).each do |event|
            raise ModelError, event if event[:type] == 'error'

            answer << event[:content] if event[:type] == 'text'
          end
          answer
        end
      end
    end
  end
end
