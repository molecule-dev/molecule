# frozen_string_literal: true

require 'date'
require_relative 'mock_server_seed'
require_relative 'mock_server_semantic'

module Molecule
  module Testing
    module MockServer
      # Single-object semantic response synthesizer for scanner-discovered endpoints.
      module SingleObjectSynthesizer
        ARRAY_FIELD_RE = /\A(?:points|items|data|results|rows|recent|top|history|entries|list|series|breakdown|
          timeline|activity|feed|chart|buckets|labels|datasets|trend|trends|posts|orders|transactions|events|
          notifications|messages|members|users|categories|tags|reviews|sessions|logs)/ix

        CHART_SERIES_RE = /\A(?:points|series|trend|trends|history|timeline|chart|chartData|graph|
          daily|weekly|monthly|overTime|byDay)/ix

        BOOL_FIELD_RE = /\A(?:is|has|can|show|enable|enabled|allow|allowed)[A-Z]?|
          active\z|visible\z|verified\z|public\z/ix

        URL_FIELD_RE = /(?:url\z|link\z|image\z|avatar\z|icon\z|photo\z)/i
        TEXT_FIELD_RE = /(?:name|title|label|slug|description|bio|message|summary|text|subject|note|headline)\z/i
        ENUM_FIELD_RE = /(?:theme|mode|status|state|type|tier|plan|role|level|visibility)\z/i
        OBJ_FIELD_RE = /(?:preferences|settings|config|metadata|\Ameta\z|options|oauthdata|profile|address|location)\z/i

        module_function

        def synthesize_single_object(fields, app_type, path)
          rng = Seed.create_seeded_random(Seed.seed_from_path(app_type, path))
          fields.each_with_index.with_object({}) do |(field, idx), obj|
            obj[field.to_s] = generate_field_value(field.to_s, rng, idx)
          end
        end

        def generate_field_value(field, rng, index)
          return generate_record_array(field, rng) if ARRAY_FIELD_RE.match?(field)

          semantic = Semantic.apply_semantic_rules_tagged(field, rng, index)
          return semantic unless semantic.equal?(Semantic::NO_MATCH)

          fallback_field_value(field, rng, index)
        end

        def fallback_field_value(field, rng, index)
          return Seed.seeded_uuid(rng) if /(_id\z|\Aid\z)/i.match?(field)
          return Seed.recent_date(rng) if /(at\z|date\z|_date|timestamp)/i.match?(field)
          return rng.call > 0.5 if BOOL_FIELD_RE.match?(field)
          return "https://picsum.photos/seed/#{index}/400/400" if URL_FIELD_RE.match?(field)

          fallback_text_or_int(field, rng)
        end

        def fallback_text_or_int(field, rng)
          return "Sample #{field}" if TEXT_FIELD_RE.match?(field)
          return 'active' if ENUM_FIELD_RE.match?(field)
          return {} if OBJ_FIELD_RE.match?(field)

          Seed.random_int(rng, 1, 1200)
        end

        def generate_record_array(field, rng)
          is_chart = CHART_SERIES_RE.match?(field)
          count = is_chart ? 7 : 5
          Array.new(count) { |idx| is_chart ? chart_point(rng, count, idx) : list_item(field, rng, idx) }
        end

        def chart_point(rng, count, idx)
          val = Seed.random_int(rng, 20, 4000)
          day = Date.new(2026, 4, 16 - (count - 1 - idx)).iso8601
          {
            'date' => day, 'label' => day[5, 5], 'value' => val, 'views' => val,
            'count' => val, 'amount' => val, 'total' => val, 'revenue' => val
          }
        end

        def list_item(field, rng, idx)
          num = Seed.random_int(rng, 10, 9000)
          {
            'id' => Seed.seeded_uuid(rng), 'title' => "Sample #{field} #{idx + 1}",
            'name' => "Sample #{field} #{idx + 1}", 'label' => "Item #{idx + 1}",
            'status' => 'published', 'date' => Seed.recent_date(rng), 'createdAt' => Seed.recent_date(rng),
            'views' => num, 'count' => num, 'value' => num, 'amount' => num, 'total' => num
          }
        end
      end
    end
  end
end
