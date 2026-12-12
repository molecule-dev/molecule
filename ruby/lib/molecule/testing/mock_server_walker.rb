# frozen_string_literal: true

require_relative 'mock_server_seed'
require_relative 'mock_server_semantic'

module Molecule
  module Testing
    module MockServer
      # Serialized Zod schema walker producing deterministic fixture records.
      module ZodWalker
        module_function

        def walk_schema(schema, field_name, rng, index)
          case fetch(schema, :type)
          when 'ZodObject' then walk_object(schema, rng, index)
          when 'ZodArray' then walk_array(schema, field_name, rng, index)
          when 'ZodString' then walk_string(field_name, rng, index)
          when 'ZodNumber' then walk_number(schema, field_name, rng, index)
          when 'ZodBoolean' then rng.call > 0.5
          else walk_wrapper_or_misc(schema, field_name, rng, index)
          end
        end

        def walk_wrapper_or_misc(schema, field_name, rng, index)
          case fetch(schema, :type)
          when 'ZodEnum' then walk_enum(schema, rng)
          when 'ZodOptional', 'ZodNullable', 'ZodUnion' then walk_inner(schema, field_name, rng, index)
          when 'ZodDefault' then walk_default(schema, field_name, rng, index)
          when 'ZodLiteral' then fetch(schema, :defaultValue)
          when 'ZodUnknown', 'ZodAny' then nil
          else walk_fallback(field_name, rng, index)
          end
        end

        def walk_enum(schema, rng)
          vals = fetch(schema, :enumValues)
          vals.is_a?(Array) && !vals.empty? ? Seed.pick(rng, vals) : 'unknown'
        end

        def walk_inner(schema, field_name, rng, index)
          inner = fetch(schema, :innerType)
          inner ? walk_schema(inner, field_name, rng, index) : nil
        end

        def walk_default(schema, field_name, rng, index)
          return fetch(schema, :defaultValue) unless fetch(schema, :defaultValue).nil?

          walk_inner(schema, field_name, rng, index)
        end

        def walk_fallback(field_name, rng, index)
          val = Semantic.apply_semantic_rules_tagged(field_name, rng, index)
          val.equal?(Semantic::NO_MATCH) ? "mock-#{field_name}" : val
        end

        def walk_object(schema, rng, index)
          shape = fetch(schema, :shape)
          return {} unless shape.is_a?(Hash)

          shape.each_with_object({}) do |(key, field_schema), acc|
            acc[key.to_s] = walk_schema(field_schema, key.to_s, rng, index)
          end
        end

        def walk_array(schema, field_name, rng, index)
          constraints = fetch(schema, :constraints)
          count = (constraints.is_a?(Hash) ? fetch(constraints, :min) : nil) || 2
          elem = fetch(schema, :elementType) || { type: 'ZodString' }
          Array.new(count) { |idx| walk_schema(elem, field_name, rng, index + idx) }
        end

        def walk_string(field_name, rng, index)
          semantic = Semantic.apply_semantic_rules(field_name, rng, index)
          semantic.is_a?(String) ? semantic : "mock-#{field_name}-#{index}"
        end

        def walk_number(schema, field_name, rng, index)
          semantic = Semantic.apply_semantic_rules(field_name, rng, index)
          return semantic if semantic.is_a?(Numeric)

          constraints = fetch(schema, :constraints) || {}
          min, max = numeric_bounds(constraints)
          value = (rng.call * (max - min)) + min
          fetch(constraints, :int) ? value.floor : ((value * 100.0) + 0.5).floor / 100.0
        end

        def numeric_bounds(constraints)
          min = fetch(constraints, :min) || 0
          max = fetch(constraints, :max) || 1000
          min = 1 if fetch(constraints, :positive) && min <= 0
          [min, max]
        end

        def generate_record(schema, rng, index)
          base = {
            'id' => Seed.seeded_uuid(rng),
            'created_at' => Seed.recent_date(rng),
            'updated_at' => Seed::FIXTURE_NOW.utc.iso8601(3)
          }
          shape = schema.is_a?(Hash) && fetch(schema, :type) == 'ZodObject' ? fetch(schema, :shape) : nil
          shape&.each { |key, field_schema| base[key.to_s] = walk_schema(field_schema, key.to_s, rng, index) }
          base
        end

        def generate_records(schema, count, app_type, path, config = nil)
          seed = (config.is_a?(Hash) ? fetch(config, :seed) : nil) || Seed.seed_from_path(app_type, path)
          rng = Seed.create_seeded_random(seed)
          Array.new(count) { |idx| generate_record(schema, rng, idx) }
        end

        def fetch(hash, key)
          return nil unless hash.is_a?(Hash)

          hash.key?(key) ? hash[key] : hash[key.to_s]
        end
      end
    end
  end
end
