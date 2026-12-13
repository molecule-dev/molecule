# frozen_string_literal: true

require_relative 'numbered_mask'
require_relative '../../analytics'
require_relative '../../logger'

module Molecule
  module Providers
    module Translations
      # The SDK signs each single-text call and resolves credentials on first use.
      class Amazon
        FORMALITY = { 'more' => 'FORMAL', 'prefer_more' => 'FORMAL', 'less' => 'INFORMAL',
                      'prefer_less' => 'INFORMAL' }.freeze

        def initialize(client: nil, **config)
          @client = client
          @config = config
          @characters = 0
          @lock = Mutex.new
        end

        def name = 'amazon'

        def region
          @config[:region] || ENV['AWS_TRANSLATE_REGION'] || ENV['AWS_REGION'] || 'us-east-1'
        end

        def translate(params)
          { translations: Array(params[:text]).map { |text| translate_one(text, params) } }
        end

        def get_supported_languages(_type = nil)
          response = client.list_languages(display_language_code: 'en')
          Array(response.languages).map do |item|
            { language: item.language_code || '', name: item.language_name || item.language_code || '' }
          end
        end

        def usage = { characterCount: @lock.synchronize { @characters }, characterLimit: Float::INFINITY }
        alias get_usage usage

        private

        def client
          @lock.synchronize { @client ||= build_client }
        end

        def build_client
          require 'aws-sdk-translate'
          endpoint = @config[:endpoint] || ENV.fetch('AWS_TRANSLATE_ENDPOINT', nil)
          credentials = @config[:credentials]
          if credentials.is_a?(Hash)
            credentials = Aws::Credentials.new(*credentials.values_at(:accessKeyId, :secretAccessKey, :sessionToken))
          end
          Aws::Translate::Client.new(**{ region:, endpoint:, credentials: }.compact)
        end

        def validate(text)
          raise 'Amazon Translate needs a non-empty text per call.' if text.empty?
          return if text.bytesize <= 10_000

          raise "Amazon Translate accepts up to 10,000 bytes of text per call, got #{text.bytesize} bytes. " \
                'Split the text and call again (TranslateText takes ONE text per call).'
        end

        def translate_one(text, params)
          validate(text)
          mask = NumberedMask.new(text, params[:protect], amazon: true)
          result = exchange(fields(mask.text, params))
          @lock.synchronize { @characters += text.encode('UTF-16LE').bytesize / 2 }
          { text: mask.restore(result.translated_text || ''),
            detectedSourceLang: result.source_language_code || params[:sourceLang] || '' }
        end

        def fields(text, params)
          body = { text:, target_language_code: params[:targetLang],
                   source_language_code: params[:sourceLang] || 'auto' }
          tone = FORMALITY[params[:formality]]
          body[:settings] = { formality: tone } if tone
          body[:terminology_names] = [params[:glossaryId]] unless params[:glossaryId].to_s.empty?
          body
        end

        def exchange(body)
          client.translate_text(body)
        rescue StandardError => e
          Molecule::Analytics.track_bond_failure(bond: 'ai-translation-amazon', operation: 'translate', error: e)
          Molecule::Logger.error('Amazon Translate error:', e.class.name)
          raise
        end
      end
    end
  end
end
