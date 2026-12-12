# frozen_string_literal: true

require_relative 'service'

module Molecule
  module Providers
    module Hosted
      # Report usage in the same UTF-16 units as the hosted translation client.
      class Translation < Service
        CODES = %w[af am ar az be bg bn bs ca cs cy da de el en es et eu fa fi fil fr ga gl gu ha he hi hr hu hy
                   id ig is it ja ka kk km kn ko ky lo lt lv mk ml mn mr ms mt my nb ne nl pa pl pt pt-BR ro ru si
                   sk sl sq sr sv sw ta te th tr uk ur uz vi yo zh zh-TW zu].freeze
        NO_KEY = 'MOLECULE_API_KEY is not set — create a project key with `mlcl apikey create` and put it in .env.'

        def initialize(**config)
          super(timeoutMs: 120_000, **config)
          @lock = Mutex.new
          @characters = 0
        end

        def translate(params)
          raise ServiceError.new(NO_KEY, nil, 'aiTranslationMolecule.error.missingKey') if @key.empty?

          headers = { 'authorization' => "Bearer #{@key}", 'content-type' => 'application/json' }
          response = exchange('translation/translate', payload(params), headers)
          refused(response) unless response[:status].between?(200, 299)
          count = character_count(params.fetch(:text))
          @lock.synchronize { @characters += count }
          JSON.parse(response[:data], symbolize_names: true)
        end

        def get_supported_languages(_type = nil)
          require_relative '../../i18n/bindings'
          CODES.map { |language| { language:, name: display_name(language) } }
        end

        def usage
          @lock.synchronize { { characterCount: @characters, characterLimit: Float::INFINITY } }
        end

        alias get_usage usage

        private

        def character_count(input)
          Array(input).sum { |text| text.encode('UTF-16LE').bytesize / 2 }
        end

        def display_name(language)
          return 'Brazilian Portuguese' if language == 'pt-BR'

          icu = Molecule::I18n::ICU
          icu.render { |*args| icu.uloc_getDisplayName(language, 'en', *args) }
        end

        def payload(params)
          body = params.slice(:text, :targetLang)
          %i[sourceLang protect context].each do |key|
            value = params[key]
            body[key] = value if value && !value.empty?
          end
          body
        end

        def refused(response)
          text = response[:data]
          data = error_body(text)
          detail = data[:error] || (text.empty? ? 'no details' : text[0, 200])
          status = response[:status]
          raise ServiceError.new("molecule.dev translation error (#{status}): #{detail}", status, data[:errorKey])
        end

        def error_body(text)
          parsed = JSON.parse(text, symbolize_names: true)
          parsed.is_a?(Hash) ? parsed : {}
        rescue JSON::ParserError
          {}
        end
      end
    end
  end
end
