# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module DrugDatabase
      # Raised when RxNav responds with a non-OK HTTP status.
      class RxNormHttpError < StandardError
        attr_reader :status

        def initialize(status)
          @status = status
          super("RxNorm API request failed with status #{status}")
        end
      end

      # Maps raw RxNav JSON payloads into DrugDatabase shapes.
      module RxNormMapper
        SOURCE = 'rxnorm'
        BRAND_TTYS = %w[BN SBD SBDC SBDF SBDG].freeze
        GENERIC_TTYS = %w[IN PIN MIN SCD SCDC SCDF SCDG].freeze
        SEVERITIES = { 'high' => 'high', 'severe' => 'high', 'contraindicated' => 'high',
                       'moderate' => 'moderate', 'medium' => 'moderate',
                       'low' => 'low', 'minor' => 'low' }.freeze

        module_function

        def flatten_groups(groups)
          return [] unless groups.is_a?(Array)

          groups.flat_map { |group| group[:conceptProperties] || [] }
        end

        def filter_groups(groups, ttys)
          return [] unless groups.is_a?(Array)

          groups.select { |group| ttys.include?(group[:tty]) }
        end

        def map_match(record)
          name = record[:name] || ''
          tty = record[:tty]
          { id: record[:rxcui] || '', name:, genericName: GENERIC_TTYS.include?(tty) ? name : nil,
            brandName: BRAND_TTYS.include?(tty) ? name : nil, source: SOURCE }
        end

        def pick_names(properties, related)
          generic, brand = initial_names(properties)
          groups = related&.dig(:relatedGroup, :conceptGroup) || []
          generic ||= first_name(groups, %w[IN PIN MIN SCD])
          brand ||= first_name(groups, %w[BN SBD])
          [generic, brand]
        end

        def initial_names(properties)
          name = properties[:name] || ''
          return [nil, nil] if name.empty?

          tty = properties[:tty]
          [GENERIC_TTYS.include?(tty) ? name : nil, BRAND_TTYS.include?(tty) ? name : nil]
        end

        def first_name(groups, ttys)
          first = flatten_groups(filter_groups(groups, ttys)).first
          first && !first[:name].to_s.empty? ? first[:name] : nil
        end

        def dosage_forms(related)
          groups = related&.dig(:relatedGroup, :conceptGroup)
          flatten_groups(filter_groups(groups, %w[DF])).filter_map do |rec|
            rec[:name] unless rec[:name].to_s.empty?
          end
        end

        def ingredients(related)
          groups = related&.dig(:relatedGroup, :conceptGroup)
          flatten_groups(filter_groups(groups, %w[IN PIN MIN])).filter_map do |rec|
            next if rec[:name].to_s.empty?

            { id: rec[:rxcui].to_s.empty? ? nil : rec[:rxcui], name: rec[:name], strength: nil }
          end
        end

        def interactions(data)
          (data[:fullInteractionTypeGroup] || []).flat_map do |group|
            (group[:fullInteractionType] || []).flat_map do |entry|
              map_interaction_entry(entry, group[:sourceName])
            end
          end
        end

        def map_interaction_entry(entry, source)
          involved = non_empty_ids(entry[:minConcept] || []) { |item| item[:rxcui] }
          sources = source.to_s.empty? ? [] : [source]
          (entry[:interactionPair] || []).map { |pair| map_pair(pair, involved, sources) }
        end

        def map_pair(pair, involved, sources)
          pair_ids = non_empty_ids(pair[:interactionConcept] || []) { |item| item.dig(:minConceptItem, :rxcui) }
          { drugIds: pair_ids.length >= 2 ? pair_ids : involved, severity: normalize_severity(pair[:severity]),
            description: pair[:description] || '', sources: }
        end

        def non_empty_ids(items)
          items.filter_map do |item|
            val = yield(item)
            val if val.is_a?(String) && !val.empty?
          end
        end

        def normalize_severity(raw)
          return 'unknown' if raw.to_s.empty?

          SEVERITIES.fetch(raw.strip.downcase, 'unknown')
        end
      end

      # NIH RxNav REST API provider for @molecule/api-drug-database-rxnorm.
      class RxNorm
        DEFAULT_BASE_URL = 'https://rxnav.nlm.nih.gov/REST'
        DEFAULT_TIMEOUT = 10_000
        DEPRECATED_STATUSES = [404, 410, 503].freeze

        def self.from_env
          base = ENV.fetch('RXNORM_BASE_URL', nil)
          base.to_s.empty? ? new : new(baseUrl: base)
        end

        def initialize(**config)
          @base_url = config.fetch(:baseUrl, DEFAULT_BASE_URL).delete_suffix('/')
          @timeout = config.fetch(:timeout, DEFAULT_TIMEOUT)
        end

        def search_drug(query)
          return [] if query.strip.empty?

          url = "#{@base_url}/drugs.json?#{URI.encode_www_form(name: query)}"
          data = fetch_json(url)
          RxNormMapper.flatten_groups(data.dig(:drugGroup, :conceptGroup)).map { |rec| RxNormMapper.map_match(rec) }
        end

        def get_drug(id)
          properties = fetch_json("#{@base_url}/rxcui/#{encode(id)}/properties.json")[:properties]
          return nil if !properties || properties[:rxcui].to_s.empty?

          related = fetch_related(id)
          generic, brand = RxNormMapper.pick_names(properties, related)
          { id: properties[:rxcui], name: properties[:name] || '', genericName: generic, brandName: brand,
            dosageForms: RxNormMapper.dosage_forms(related), ingredients: RxNormMapper.ingredients(related),
            source: RxNormMapper::SOURCE }
        end

        def check_interactions(drug_ids)
          return [] if drug_ids.length < 2

          url = "#{@base_url}/interaction/list.json?#{URI.encode_www_form(rxcuis: drug_ids.join(' '))}"
          RxNormMapper.interactions(fetch_json(url))
        rescue RxNormHttpError => e
          return [] if DEPRECATED_STATUSES.include?(e.status)

          raise
        end

        def get_ndcs(drug_id)
          data = fetch_json("#{@base_url}/rxcui/#{encode(drug_id)}/ndcs.json")
          ndcs = data.dig(:ndcGroup, :ndcList, :ndc) || []
          ndcs.select { |val| val.is_a?(String) && !val.empty? }
        end

        private

        def fetch_related(id)
          url = "#{@base_url}/rxcui/#{encode(id)}/related.json?#{URI.encode_www_form(tty: 'IN SBD SCD DF BN')}"
          fetch_json(url)
        rescue StandardError
          nil
        end

        def encode(segment) = URI.encode_uri_component(segment.to_s)

        def fetch_json(url)
          response = Molecule::HTTP.get(url, headers: { 'Accept' => 'application/json' },
                                             timeout: @timeout, responseType: 'text')
          JSON.parse(response.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          raise RxNormHttpError, e.response.fetch(:status)
        end
      end
    end
  end
end
