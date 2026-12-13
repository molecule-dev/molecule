# frozen_string_literal: true

require_relative 'mock_server_seed'
require_relative 'mock_server_semantic_pools'

module Molecule
  module Testing
    module MockServer
      # Field-name heuristic rules for generating realistic fixture values.
      module Semantic
        P = SemanticPools

        AGG_COUNT_RE = /\A(?:total|num|count)[A-Z]|(?:posts|views|comments|claps|likes|followers|following|
          members|users|orders|visitors|sessions|clicks|impressions|downloads|subscribers|projects|tasks|
          messages|notifications|reviews|bookings|files|items|count)\z/ix

        IDENTITY_RULES = [
          { pattern: /\Aid\z|_id\z/, generate: ->(rng, _) { Seed.seeded_uuid(rng) } },
          { pattern: /\Afirst_?name\z/i, generate: ->(rng, _) { Seed.pick(rng, P::FIRST_NAMES) } },
          { pattern: /\Alast_?name\z/i, generate: ->(rng, _) { Seed.pick(rng, P::LAST_NAMES) } },
          { pattern: /\A(?:name|display_?name|full_?name)\z/i,
            generate: ->(rng, _) { "#{Seed.pick(rng, P::FIRST_NAMES)} #{Seed.pick(rng, P::LAST_NAMES)}" } },
          { pattern: /\Atitle\z/i, generate: ->(rng, _) { Seed.pick(rng, P::REVIEW_TITLES) } },
          { pattern: /\Aemail\z|_email\z/i, generate: ->(rng, _) { Semantic.generate_email(rng) } }
        ].freeze

        FINANCE_RULES = [
          { pattern: /\A(?:amount|price|balance|total|subtotal)\z/i,
            generate: ->(rng, _) { Seed.random_dollars(rng, 1, 5000) } },
          { pattern: /\A(?:target_amount|initial_balance)\z/i,
            generate: ->(rng, _) { Seed.random_dollars(rng, 1000, 50_000) } },
          { pattern: /\A(?:current_amount|spent)\z/i,
            generate: ->(rng, _) { Seed.random_dollars(rng, 0, 20_000) } },
          { pattern: /\Atax\z/i, generate: ->(rng, _) { Seed.random_dollars(rng, 0, 500) } },
          { pattern: /\Acurrency\z/i, generate: ->(_, _) { 'USD' } },
          { pattern: /\Adescription\z/i, generate: ->(rng, _) { Seed.pick(rng, P::MERCHANT_NAMES) } },
          { pattern: /\A(?:body|content|text)\z/i, generate: ->(rng, _) { Seed.pick(rng, P::SENTENCES) } },
          { pattern: /\Anotes\z/i, generate: ->(rng, _) { Seed.pick(rng, P::NOTES) } },
          { pattern: /\Areason\z/i, generate: ->(rng, _) { Seed.pick(rng, P::REASONS) } },
          { pattern: /\A(?:category|category_name)\z/i, generate: ->(rng, _) { Seed.pick(rng, P::CATEGORY_NAMES) } },
          { pattern: /\Ainstitution\z/i, generate: ->(rng, _) { Seed.pick(rng, P::INSTITUTION_NAMES) } },
          { pattern: /\Atype\z/i, generate: ->(rng, _) { Seed.pick(rng, P::ACCOUNT_TYPES) } },
          { pattern: /\Astatus\z/i, generate: ->(_, _) { 'active' } },
          { pattern: /\A(?:created_at|updated_at|date)\z/i, generate: ->(rng, _) { Seed.recent_date(rng) } },
          { pattern: /\Atarget_date\z/i, generate: ->(rng, _) { Seed.future_date(rng, 365) } },
          { pattern: /\A(?:featured|is_active|enabled)\z/i, generate: ->(rng, _) { rng.call > 0.5 } }
        ].freeze

        METRIC_RULES = [
          { pattern: /(?:revenue|earnings|sales|spend|spent|cost|payout|mrr|arr)\z/i,
            generate: ->(rng, _) { Seed.random_dollars(rng, 500, 250_000) } },
          { pattern: AGG_COUNT_RE, generate: ->(rng, _) { Seed.random_int(rng, 12, 8400) } },
          { pattern: /(?:streak|streakdays|activedays|windowdays|days|weeks|months)\z/i,
            generate: ->(rng, _) { Seed.random_int(rng, 1, 30) } },
          { pattern: /words/i, generate: ->(rng, _) { Seed.random_int(rng, 800, 42_000) } },
          { pattern: /(?:rate|percent|percentage|ratio|growth|change|completion|progress|score)\z/i,
            generate: ->(rng, _) { Seed.random_int(rng, 1, 98) } },
          { pattern: /\A(?:avg|average|mean)|(?:_avg|average|readtime|duration)\z/i,
            generate: ->(rng, _) { Seed.random_int(rng, 1, 60) } },
          { pattern: /\A(?:quantity|count|available|reserved)\z/i,
            generate: ->(rng, _) { Seed.random_int(rng, 0, 100) } },
          { pattern: /\Arating\z/i, generate: ->(rng, _) { Seed.random_int(rng, 3, 5) } },
          { pattern: /\Amonth\z/i, generate: ->(rng, _) { Seed.random_int(rng, 1, 12) } },
          { pattern: /\Ayear\z/i, generate: ->(_, _) { 2026 } },
          { pattern: /\Atotal_sold\z/i, generate: ->(rng, _) { Seed.random_int(rng, 10, 500) } },
          { pattern: /\Apage\z/i, generate: ->(_, _) { 1 } },
          { pattern: /\Alimit\z/i, generate: ->(_, _) { 20 } }
        ].freeze

        MISC_RULES = [
          { pattern: /\Acolor\z/i, generate: ->(rng, _) { Seed.pick(rng, P::COLORS) } },
          { pattern: /\Aicon\z/i, generate: ->(rng, _) { Seed.pick(rng, P::ICONS) } },
          { pattern: /\Asku\z/i, generate: ->(rng, _) { Seed.pick(rng, P::SKUS) } },
          { pattern: /\Atags\z/i, generate: ->(rng, _) { Semantic.generate_tags(rng) } },
          { pattern: /\A(?:line1|address_line_?1|street)\z/i,
            generate: ->(rng, _) { "#{Seed.random_int(rng, 100, 9999)} #{Seed.pick(rng, P::STREET_NAMES)}" } },
          { pattern: /\A(?:line2|address_line_?2)\z/i,
            generate: ->(rng, _) { rng.call > 0.6 ? "Apt #{Seed.random_int(rng, 1, 400)}" : '' } },
          { pattern: /\Acity\z/i, generate: ->(rng, _) { Seed.pick(rng, P::CITIES) } },
          { pattern: /\A(?:state|province)\z/i, generate: ->(rng, _) { Seed.pick(rng, P::STATES) } },
          { pattern: /\A(?:postal_?code|zip_?code|zip)\z/i,
            generate: ->(rng, _) { Seed.random_int(rng, 10_000, 99_999).to_s } },
          { pattern: /\Acountry\z/i, generate: ->(rng, _) { Seed.pick(rng, P::COUNTRIES) } },
          { pattern: /\A(?:image|image_url|avatar|thumbnail)\z/i,
            generate: ->(_, idx) { "https://picsum.photos/seed/#{idx}/400/400" } },
          { pattern: /\A(?:images|thumbnails)\z/i,
            generate: ->(_, idx) { ["https://picsum.photos/seed/#{idx}/400/400"] } },
          { pattern: /\A(?:url|link)\z/i, generate: ->(_, idx) { "https://example.com/item/#{idx}" } },
          { pattern: /\Aaccount_number\z/i, generate: ->(rng, _) { "****#{Seed.random_int(rng, 1000, 9999)}" } },
          { pattern: /\Apayment_method_id\z/i,
            generate: ->(rng, _) { "pm_#{Seed.seeded_uuid(rng).delete('-')[0, 24]}" } },
          { pattern: /\Aproduct_name\z/i,
            generate: ->(rng, _) { "#{Seed.pick(rng, P::PRODUCT_ADJECTIVES)} #{Seed.pick(rng, P::PRODUCT_NOUNS)}" } },
          { pattern: /\Avariants\z/i, generate: ->(_, _) { [] } }
        ].freeze

        DEFAULT_SEMANTIC_RULES = (IDENTITY_RULES + FINANCE_RULES + METRIC_RULES + MISC_RULES).freeze
        NO_MATCH = Object.new.freeze

        module_function

        def apply_semantic_rules(field_name, rng, index, rules = DEFAULT_SEMANTIC_RULES)
          match = rules.find { |rule| rule[:pattern].match?(field_name.to_s) }
          match ? match[:generate].call(rng, index) : nil
        end

        def apply_semantic_rules_tagged(field_name, rng, index, rules = DEFAULT_SEMANTIC_RULES)
          match = rules.find { |rule| rule[:pattern].match?(field_name.to_s) }
          match ? match[:generate].call(rng, index) : NO_MATCH
        end

        def generate_email(rng)
          first = Seed.pick(rng, P::FIRST_NAMES).downcase
          last = Seed.pick(rng, P::LAST_NAMES).downcase
          "#{first}.#{last}@#{Seed.pick(rng, P::EMAIL_DOMAINS)}"
        end

        def generate_tags(rng)
          Array.new(Seed.random_int(rng, 1, 3)) { Seed.pick(rng, P::TAGS) }
        end
      end
    end
  end
end
