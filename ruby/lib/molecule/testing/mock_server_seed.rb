# frozen_string_literal: true

require 'time'

module Molecule
  module Testing
    module MockServer
      # Deterministic Mulberry32 PRNG and seeded data primitives.
      module Seed
        FIXTURE_NOW = Time.utc(2026, 4, 1, 12, 0, 0).freeze
        UINT32_MOD = 4_294_967_296.0
        DAY_SECONDS = 86_400

        module_function

        def u32(val)
          val & 0xffffffff
        end

        def i32(val)
          masked = val & 0xffffffff
          masked >= 0x80000000 ? masked - 0x100000000 : masked
        end

        def imul(lhs, rhs)
          i32(u32(lhs) * u32(rhs))
        end

        def create_seeded_random(seed)
          state = i32(seed)
          lambda do
            state = i32(state + 0x6d2b79f5)
            mulberry_step(state)
          end
        end

        def mulberry_step(state)
          first = mix_u32(state, 15, 1)
          second = i32(i32(first + mix_u32(first, 7, 61)) ^ first)
          u32(second ^ (u32(second) >> 14)).to_f / UINT32_MOD
        end

        def mix_u32(val, shift, mask)
          imul(i32(val ^ (u32(val) >> shift)), i32(mask | val))
        end

        def seed_from_path(app_type, path)
          hash = 0
          "#{app_type}:#{path}".each_codepoint do |code|
            hash = i32((hash << 5) - hash + code)
          end
          u32(hash)
        end

        def pick(rng, arr)
          arr[(rng.call * arr.length).floor]
        end

        def random_int(rng, min, max)
          (rng.call * (max - min + 1)).floor + min
        end

        def random_dollars(rng, min, max)
          raw = ((rng.call * (max - min)) + min) * 100.0
          (raw + 0.5).floor / 100.0
        end

        def recent_date(rng, days_back = 90)
          offset = (rng.call * days_back).floor * DAY_SECONDS
          (FIXTURE_NOW - offset).utc.iso8601(3)
        end

        def future_date(rng, days_ahead = 365)
          offset = (rng.call * days_ahead).floor * DAY_SECONDS
          (FIXTURE_NOW + offset).utc.iso8601(3)
        end

        def seeded_uuid(rng)
          hex = ->(count) { Array.new(count) { (rng.call * 16).floor.to_s(16) }.join }
          "#{hex.call(8)}-#{hex.call(4)}-4#{hex.call(3)}-#{hex.call(1)}#{hex.call(3)}-#{hex.call(12)}"
        end
      end
    end
  end
end
