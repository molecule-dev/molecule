# frozen_string_literal: true

require_relative '../http'

module Molecule
  module Providers
    # Search Brave's web index using a subscription key.
    class Brave
      # HTTP status is zero for local validation failures.
      class Error < StandardError
        attr_reader :status

        def initialize(message, status = 0)
          @status = status
          super(message)
        end
      end

      MISSING = 'BRAVE_SEARCH_API_KEY is not set. Create a subscription at https://brave.com/search/api/ ' \
                'and put the key in the API .env.'

      def initialize(**config)
        @api_key = config.fetch(:apiKey) { ENV.fetch('BRAVE_SEARCH_API_KEY', '') }
        @url = config.fetch(:baseUrl, 'https://api.search.brave.com').sub(%r{/+\z}, '')
        @timeout = config.fetch(:timeoutMs, 15_000)
        @defaults = config.slice(:count, :country, :searchLang)
      end

      def name = 'brave'

      def search(query, options = nil)
        validate(query)
        data = fetch(params(query, @defaults.merge((options || {}).compact)))
        results = Array(data.dig(:web, :results)).map { |item| result(item) }
        { query: data.dig(:query, :original) || query, results: }
      end

      private

      def validate(query)
        raise Error, '"query" must be non-empty text.' unless query.is_a?(String) && !query.strip.empty?

        size = query.encode('UTF-16LE').bytesize / 2
        raise Error, "The query is #{size} characters; the limit is 400." if size > 400
        raise Error, MISSING if @api_key.empty?
      end

      def params(query, options)
        fields = { q: query, count: (options[:count] || 5).clamp(1, 20),
                   country: options[:country], search_lang: options[:searchLang] }
        URI.encode_www_form(fields.reject { |_, v| v.to_s.empty? })
      end

      def fetch(params)
        headers = { 'Accept' => 'application/json', 'X-Subscription-Token' => @api_key }
        response = Molecule::HTTP.get("#{@url}/res/v1/web/search?#{params}", headers:, timeout: @timeout,
                                                                             responseType: 'text', redirect: 'error')
        JSON.parse(response[:data], symbolize_names: true)
      rescue Molecule::HTTP::Error => e
        raise unless e.response

        code = e.response[:status]
        raise Error.new("Brave web search failed (#{code}): #{e.response[:data][0, 200]}", code)
      rescue JSON::ParserError
        raise Error.new("Brave returned #{response[:status]} with a non-JSON body.", response[:status])
      end

      def result(item)
        row = { title: item[:title] || '', url: item[:url] || '' }
        row[:description] = item[:description] unless item[:description].to_s.empty?
        row
      end
    end
  end
end
