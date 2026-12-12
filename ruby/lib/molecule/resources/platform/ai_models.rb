# frozen_string_literal: true

require 'json'
require 'time'
require_relative '../../bond'
require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Peak-hour window evaluation and token-cost helpers for AI models.
      module AiModelPeak
        USAGE_MAP = {
          inputTokens: 'inputPricePerMTok',
          outputTokens: 'outputPricePerMTok',
          cacheReadInputTokens: 'cacheReadPricePerMTok',
          cacheCreationInputTokens: 'cacheWritePricePerMTok'
        }.freeze

        module_function

        def match_window(peak, utc_time)
          minute = (utc_time.hour * 60) + utc_time.min
          matched = peak['windows'].any? { |w| window_matches?(w, peak['excludedDatesUtc'], utc_time, minute) }
          matched ? peak['multiplier'] : 1
        end

        def window_matches?(window, excluded_dates, utc_time, minute)
          wraps = window['startMinuteUtc'] > window['endMinuteUtc']
          return false unless in_minute_range?(minute, window['startMinuteUtc'], window['endMinuteUtc'], wraps)

          started_yesterday = wraps && minute < window['endMinuteUtc']
          return false unless weekday_matches?(window['daysOfWeekUtc'], utc_time, started_yesterday)

          !excluded_date?(excluded_dates, utc_time, started_yesterday)
        end

        def in_minute_range?(minute, start_min, end_min, wraps)
          wraps ? (minute >= start_min || minute < end_min) : (minute >= start_min && minute < end_min)
        end

        def weekday_matches?(days, utc_time, started_yesterday)
          return true unless days.is_a?(Array) && !days.empty?

          day = started_yesterday ? (utc_time.wday + 6) % 7 : utc_time.wday
          days.include?(day)
        end

        def excluded_date?(dates, utc_time, started_yesterday)
          return false unless dates.is_a?(Array) && !dates.empty?

          started = started_yesterday ? utc_time - 86_400 : utc_time
          dates.include?(started.strftime('%Y-%m-%d'))
        end

        def token_cost(usage, rates, mult)
          total = USAGE_MAP.sum { |usage_key, rate_key| usage[usage_key].to_f * rates[rate_key].to_f }
          (total / 1_000_000.0) * mult
        end

        def web_search_cost(model_def, usage)
          (usage[:webSearchRequests].to_f / 1000.0) * model_def['webSearchPricePer1k'].to_f
        end

        def parse_time(raw)
          Time.iso8601(raw)
        rescue ArgumentError
          parse_fallback_time(raw)
        end

        def parse_fallback_time(raw)
          Time.parse(raw)
        rescue ArgumentError
          nil
        end
      end

      # Scheduled, region, and long-context pricing resolution for AI models.
      module AiModelPricing
        RATE_KEYS = %w[inputPricePerMTok outputPricePerMTok cacheReadPricePerMTok cacheWritePricePerMTok].freeze

        module_function

        def scheduled_applies?(model_def, at_time)
          scheduled = model_def['scheduledPricing']
          return false unless scheduled.is_a?(Hash) && scheduled['effectiveFrom'].is_a?(String)

          effective_from = AiModelPeak.parse_time(scheduled['effectiveFrom'])
          effective_from ? at_time.to_f >= effective_from.to_f : false
        end

        def effective_base_rates(model_def, at_time = Time.now)
          source = scheduled_applies?(model_def, at_time) ? model_def['scheduledPricing'] : model_def
          pick_rates(source)
        end

        def effective_peak_pricing(model_def, at_time = Time.now)
          scheduled = model_def['scheduledPricing']
          if scheduled.is_a?(Hash) && scheduled['peakPricing'] && scheduled_applies?(model_def, at_time)
            return scheduled['peakPricing']
          end

          model_def['peakPricing']
        end

        def effective_long_context_pricing(model_def, at_time = Time.now)
          scheduled = model_def['scheduledPricing']
          if scheduled.is_a?(Hash) && scheduled['longContextPricing'] && scheduled_applies?(model_def, at_time)
            return scheduled['longContextPricing']
          end

          model_def['longContextPricing']
        end

        def with_effective_pricing(model_def, at_time = Time.now)
          return model_def unless model_def['scheduledPricing']

          projected = model_def.except('scheduledPricing').merge(effective_base_rates(model_def, at_time))
          assign_optional(projected, 'peakPricing', effective_peak_pricing(model_def, at_time))
          assign_optional(projected, 'longContextPricing', effective_long_context_pricing(model_def, at_time))
          projected
        end

        def effective_model_region(model_def, requested = nil)
          regions = model_def&.fetch('regions', nil) || ['us']
          return requested if requested && !requested.empty? && regions.include?(requested)

          regions.first || 'us'
        end

        def model_region_rates(model_def, requested = nil, at_time = Time.now, prompt_tokens = nil)
          override = model_def['regionPricing']&.[](effective_model_region(model_def, requested))
          return region_override_rates(override) if override

          long_band = effective_long_context_pricing(model_def, at_time)
          if long_band && prompt_tokens.is_a?(Numeric) && prompt_tokens > long_band['aboveInputTokens']
            return pick_rates(long_band)
          end

          effective_base_rates(model_def, at_time)
        end

        def price_multiplier_at(model_def, at_time = Time.now, region = nil)
          return 1 unless model_def
          return 1 if model_def['regionPricing']&.[](effective_model_region(model_def, region))

          peak = effective_peak_pricing(model_def, at_time)
          return 1 unless peak.is_a?(Hash) && peak['windows'].is_a?(Array) && !peak['windows'].empty?

          AiModelPeak.match_window(peak, at_time.getutc)
        end

        def calculate_cost(model_def, usage, region: nil, at_time: Time.now, fast: false)
          rates = resolve_turn_rates(model_def, usage, region:, at_time:, fast:)
          mult = fast ? 1 : price_multiplier_at(model_def, at_time, region)
          AiModelPeak.token_cost(usage, rates, mult) + AiModelPeak.web_search_cost(model_def, usage)
        end

        def pick_rates(source) = RATE_KEYS.to_h { |k| [k, source[k]] }

        def region_override_rates(override)
          input = override['inputPricePerMTok']
          {
            'inputPricePerMTok' => input,
            'outputPricePerMTok' => override['outputPricePerMTok'],
            'cacheReadPricePerMTok' => override.fetch('cacheReadPricePerMTok', input),
            'cacheWritePricePerMTok' => override.fetch('cacheWritePricePerMTok', input)
          }
        end

        def resolve_turn_rates(model_def, usage, region:, at_time:, fast:)
          return pick_rates(model_def['fastPricing']) if fast && model_def['fastPricing']

          prompt = usage[:inputTokens].to_f + usage[:cacheReadInputTokens].to_f + usage[:cacheCreationInputTokens].to_f
          model_region_rates(model_def, region, at_time, prompt)
        end

        def assign_optional(hash, key, value)
          hash[key] = value unless value.nil?
        end
      end

      # Port of @molecule/api-resource-ai-models (catalog lookups, pricing, and GET /ai/models).
      module AiModels
        CATALOG_PATH = File.expand_path('../../../../data/ai_model_catalog.json', __dir__)
        MODELS = JSON.parse(File.read(CATALOG_PATH, encoding: 'UTF-8')).freeze

        ROUTES = [
          { method: 'get', path: '/ai/models', handler: 'list', middlewares: ['authenticate'] }.freeze
        ].freeze

        class << self
          def selectable_model?(model)
            model.is_a?(Hash) && !model['disabled'] && !model['supersededBy']
          end
          alias is_selectable_model selectable_model?

          def model_ids
            @model_ids ||= Set.new(MODELS.select { |m| selectable_model?(m) }.map { |m| m['id'] }).freeze
          end

          def get_model(id) = MODELS.find { |m| m['id'] == id }
          def get_models_by_provider(provider) = MODELS.select { |m| m['provider'] == provider.to_s }

          def get_available_models(available_providers)
            providers = Set.new(available_providers.map(&:to_s))
            MODELS.select { |m| providers.include?(m['provider']) && selectable_model?(m) }
          end

          def resolve_selectable_model_id(id)
            model = get_model(id)
            hops = 0
            while model && !selectable_model?(model) && hops <= MODELS.length
              return nil unless model['supersededBy']

              model = get_model(model['supersededBy'])
              hops += 1
            end
            model && selectable_model?(model) ? model['id'] : nil
          end

          def filter_by_capabilities(models = MODELS, **caps)
            models.select { |m| caps.all? { |key, expected| m[key.to_s] == expected } }
          end

          %i[effective_base_rates effective_peak_pricing effective_long_context_pricing with_effective_pricing
             effective_model_region model_region_rates price_multiplier_at calculate_cost].each do |op|
            define_method(op) { |*args, **kwargs| AiModelPricing.public_send(op, *args, **kwargs) }
          end

          def list(_req, res, now: Time.now)
            return HttpHelpers.unauthorized_json(res) unless HttpHelpers.session_user_id(res)

            bonded = Set.new(Molecule::Bond.get_all('ai').keys.map(&:to_s))
            models = MODELS.select { |m| bonded.include?(m['provider']) && selectable_model?(m) }
                           .map { |m| with_effective_pricing(m, now) }
            res.json({ 'models' => models })
          end

          def request_handler_map = { 'list' => method(:list) }
        end

        MODEL_IDS = model_ids
      end
    end
  end
end
