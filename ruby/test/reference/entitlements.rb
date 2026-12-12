# frozen_string_literal: true

require_relative '../../lib/molecule/entitlements'

# Isolate global database and entitlement provider registrations from Rails.
class PlanFixture
  API = Molecule::Entitlements
  APP = ->(_) { [204, {}, []] }
  GET_LIMIT = ->(limits) { limits.fetch(:posts) }

  def initialize(input)
    @users = input[:users]
    @reads = []
    config = input[:config]
    @order = config[:categoryOrder]
    @options = { tiers: config[:tiers], category_order: @order, default_plan_key: config[:defaultPlanKey] }
    Molecule::Database.store = self
  end

  def find_by_id(table, id)
    @reads << [table, id]
    @users[id.to_sym]
  end

  def errors
    [-> { API.provider }, -> { API.define_tiers(**@options, default_plan_key: 'other') },
     -> { API.define_tiers(**@options, category_order: @order.first(2)) }].map do |action|
      action.call
    rescue Molecule::Bond::ConfigurationError, ArgumentError => e
      e.message
    end
  end

  def lookup
    registry = API.define_tiers(**@options)
    API.provider = registry
    plans = [nil, 'basic', 'unknown', 'paid'].map { |key| registry.find_tier(key) }
    ranks = (@order + ['missing']).map { |key| [registry.category_rank(key), registry.next_category(key)] }
    [API.provider?, registry.all_tiers, registry.default_tier, *plans, *ranks]
  end

  def limits
    @order.map do |category|
      API.build_limit_error(category:, limit_type: 'posts', current_limit: 2,
                            retry_after: 0, resolve_upgraded_limit: GET_LIMIT)
    end
  end

  def cache
    resolver = ->(key, _, id) { id == 'special' ? 'paid' : key }
    API.configure_plan_cache(max_entries: 2, effective_plan_key_resolver: resolver)
    rows = %w[trial past trial special past trial guest unknown missing].map do |id|
      [API.cached_plan_state(id), API.plan_cache_size]
    end
    API.invalidate_cached_plan_key('unknown')
    rows << API.plan_cache_size
    rows << sweep
  end

  def sweep
    API.clear_plan_cache
    API.configure_plan_cache(ttl_ms: 0)
    API.cached_plan_key('past')
    API.sweep_expired_plan_cache_entries
    API.configure_plan_cache(ttl_ms: 300_000, max_entries: 100)
    API.plan_cache_size
  end

  def rules
    [API.require_category(APP, 'pro', 'free'), API.require_category_at_least(APP, 'pro'),
     API.require_category_at_least(APP, 'unknown'),
     API.enforce_limit(APP, limit_type: 'posts', get_limit: GET_LIMIT,
                            get_current: ->(_, env) { env[:count] }, status: 429)]
  end

  def requests(id)
    [0, 1, 2, 8].product(rules).map do |count, rule|
      code, _, body = rule.call('molecule.session' => { userId: id }, count:)
      [code, body.empty? ? nil : JSON.parse(body.join)]
    end
  end

  def run
    rows = [errors, lookup, limits, cache, @reads]
    [nil, *@users.keys.map(&:to_s), 'missing'].each do |id|
      rows << API.effective_tier(id)
      rows.concat(requests(id))
    end
    rows
  end
end

puts JSON.generate(PlanFixture.new(JSON.parse($stdin.read, symbolize_names: true)).run)
