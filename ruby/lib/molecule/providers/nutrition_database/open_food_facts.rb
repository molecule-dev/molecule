# frozen_string_literal: true

require 'json'
require 'time'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module NutritionDatabase
      RATE_LIMITED = 'RATE_LIMITED'

      # Raised on HTTP 429 from Open Food Facts.
      class OpenFoodFactsRateLimitedError < StandardError
        attr_reader :code, :retry_after_seconds

        alias retry_after retry_after_seconds

        def initialize(message, retry_after_seconds)
          @code = RATE_LIMITED
          @retry_after_seconds = retry_after_seconds
          super(message)
        end
      end

      # Raised on other non-OK HTTP statuses from Open Food Facts.
      class OpenFoodFactsHttpError < StandardError
        attr_reader :status

        def initialize(status)
          @status = status
          super("Open Food Facts API request failed with status #{status}")
        end
      end

      # Maps Open Food Facts product records onto NutritionDatabase shapes.
      module OpenFoodFactsMapper
        SOURCE = 'open-food-facts'
        LIQUID_RE = /\b(ml|cl|dl|l|liter|litre)\b/
        FACT_FIELDS = {
          calories: 'energy-kcal', protein: 'proteins', fat: 'fat', saturatedFat: 'saturated-fat',
          carbs: 'carbohydrates', sugar: 'sugars', fiber: 'fiber'
        }.freeze

        module_function

        def map_product(product)
          unit = reference_unit(product)
          nutriments = product[:nutriments] || {}
          { id: product[:code] || product[:_id] || '', name: pick_text(product, :product_name, :product_name_en),
            brand: pick_brand(product), barcode: non_empty(product[:code]),
            nutrition: nutrition_facts(nutriments, '100g', 100, unit), perServing: per_serving(product, unit),
            imageUrl: non_empty(product[:image_front_url]) || non_empty(product[:image_url]),
            ingredientsText: pick_text(product, :ingredients_text, :ingredients_text_en), source: SOURCE }
        end

        def reference_unit(product)
          unit = product[:product_quantity_unit]&.downcase
          return 'ml' if %w[ml l].include?(unit)

          product[:quantity].to_s.downcase.match?(LIQUID_RE) ? 'ml' : 'g'
        end

        def number_or_null(value)
          return normalize_num(value) if value.is_a?(Numeric) && value.finite?
          return nil unless value.is_a?(String)
          return 0 if value.strip.empty?

          parsed = Float(value, exception: false)
          parsed&.finite? ? normalize_num(parsed) : nil
        end

        def normalize_num(value)
          return value if value.is_a?(Integer)

          (value % 1).zero? ? value.to_i : value
        end

        def nutrition_facts(nutriments, suffix, quantity, unit)
          result = { referenceQuantity: quantity, referenceUnit: unit }
          FACT_FIELDS.each { |key, prefix| result[key] = number_or_null(nutriments[:"#{prefix}_#{suffix}"]) }
          result[:sodium] = sodium_mg(nutriments, suffix)
          result
        end

        def sodium_mg(nutriments, suffix)
          sodium = number_or_null(nutriments[:"sodium_#{suffix}"])
          return normalize_num(sodium * 1000) unless sodium.nil?

          salt = number_or_null(nutriments[:"salt_#{suffix}"])
          salt.nil? ? nil : normalize_num((salt / 2.5) * 1000)
        end

        def per_serving(product, unit)
          nutriments = product[:nutriments]
          quantity = number_or_null(product[:serving_quantity])
          return nil unless nutriments && quantity&.positive?

          facts = nutrition_facts(nutriments, 'serving', quantity, unit)
          return nil if facts.values_at(*FACT_FIELDS.keys, :sodium).all?(&:nil?)

          facts.merge(serving: { quantity:, unit:, label: product[:serving_size].to_s.strip })
        end

        def pick_text(product, primary, fallback)
          return product[primary] if product[primary].is_a?(String) && !product[primary].strip.empty?
          return product[fallback] if product[fallback].is_a?(String) && !product[fallback].strip.empty?

          ''
        end

        def pick_brand(product)
          first = product[:brands].is_a?(String) ? product[:brands].split(',').first&.strip : nil
          non_empty(first)
        end

        def non_empty(value)
          value.is_a?(String) && !value.empty? ? value : nil
        end
      end

      # Open Food Facts REST API provider for @molecule/api-nutrition-database-open-food-facts.
      class OpenFoodFacts
        DEFAULT_BASE_URL = 'https://world.openfoodfacts.org'
        DEFAULT_USER_AGENT = 'OpenFoodFactsClient/1.0'
        DEFAULT_TIMEOUT = 10_000
        FIELDS = %w[
          code _id product_name product_name_en brands image_front_url image_url
          ingredients_text ingredients_text_en serving_size serving_quantity
          product_quantity_unit quantity nutriments
        ].join(',').freeze

        def self.from_env
          config = {}
          base = ENV.fetch('OPEN_FOOD_FACTS_BASE_URL', nil)
          agent = ENV.fetch('OPEN_FOOD_FACTS_USER_AGENT', nil)
          config[:baseUrl] = base unless base.to_s.empty?
          config[:userAgent] = agent unless agent.to_s.empty?
          new(**config)
        end

        def initialize(**config)
          @base_url = config.fetch(:baseUrl, DEFAULT_BASE_URL)
          @user_agent = config.fetch(:userAgent, DEFAULT_USER_AGENT)
          @timeout = config.fetch(:timeout, DEFAULT_TIMEOUT)
        end

        def search_food(query, options = {})
          opts = options || {}
          params = {
            search_terms: query, json: '1',
            page_size: (opts[:limit].nil? ? 20 : opts[:limit]).to_s,
            page: (opts[:page].nil? ? 1 : opts[:page]).to_s, fields: FIELDS
          }
          data = fetch_json("#{@base_url}/cgi/search.pl?#{URI.encode_www_form(params)}")
          (data[:products] || []).map { |item| OpenFoodFactsMapper.map_product(item) }
        end

        def get_food_by_barcode(barcode)
          data = fetch_json("#{@base_url}/api/v2/product/#{URI.encode_uri_component(barcode.to_s)}.json")
          return nil if data[:status] != 1 || !data[:product]

          OpenFoodFactsMapper.map_product(data[:product])
        end

        alias get_food get_food_by_barcode

        private

        def fetch_json(url)
          headers = { 'Accept' => 'application/json', 'User-Agent' => @user_agent }
          response = Molecule::HTTP.get(url, headers:, timeout: @timeout, responseType: 'text')
          JSON.parse(response.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          handle_http_error(e.response)
        end

        def handle_http_error(response)
          status = response.fetch(:status)
          if status == 429
            retry_after = parse_retry_after(header_value(response[:headers], 'retry-after'))
            raise OpenFoodFactsRateLimitedError.new('Open Food Facts API rate limit exceeded (HTTP 429)', retry_after)
          end

          raise OpenFoodFactsHttpError, status
        end

        def header_value(headers, target)
          return nil unless headers.is_a?(Hash)

          _, value = headers.find { |k, _| k.to_s.downcase == target }
          value
        end

        def parse_retry_after(raw)
          trimmed = raw.to_s.strip
          return nil if trimmed.empty?

          num = Float(trimmed, exception: false)
          return num.floor if num&.finite? && num >= 0

          parse_http_date(trimmed)
        end

        def parse_http_date(trimmed)
          delta = Time.httpdate(trimmed).to_f - Time.now.to_f
          delta.positive? ? delta.ceil : 0
        rescue ArgumentError
          nil
        end
      end
    end
  end
end
