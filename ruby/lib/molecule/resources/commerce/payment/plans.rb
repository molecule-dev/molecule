# frozen_string_literal: true

require_relative '../support'

module Molecule
  module Resources
    module Commerce
      module Payment
        # Built-in subscription plan definitions and shared registry matching payment/src/plans.ts.
        module Plans
          class << self
            def plans
              @plans ||= build_default_plans
            end

            def register_plans(custom_plans)
              custom_plans.each { |key, plan| plans[key.to_s] = plan.transform_keys(&:to_s) }
            end

            def reset_plans!
              @plans = build_default_plans
            end

            def default_plan = plans['']
            def stripe_monthly = plans['stripeMonthly']
            def stripe_yearly = plans['stripeYearly']
            def apple_monthly = plans['appleMonthly']
            def apple_yearly = plans['appleYearly']
            def google_monthly = plans['googleMonthly']
            def google_yearly = plans['googleYearly']

            private

            def build_default_plans
              {
                '' => free_plan,
                'stripeMonthly' => monthly_plan('stripeMonthly', 'stripe', stripe_product_id, '$5'),
                'stripeYearly' => yearly_plan('stripeYearly', 'stripe', stripe_product_id, '$55'),
                'appleMonthly' => monthly_plan('appleMonthly', 'apple', 'molecule_monthly_early_adopter', '$5.99'),
                'appleYearly' => yearly_plan('appleYearly', 'apple', 'molecule_yearly_early_adopter', '$64.99'),
                'googleMonthly' => monthly_plan('googleMonthly', 'google', 'monthly_early_adopter', '$5.99'),
                'googleYearly' => yearly_plan('googleYearly', 'google', 'yearly_early_adopter', '$64.99')
              }
            end

            def stripe_product_id
              ENV['NODE_ENV'] == 'production' ? 'price_prod_id' : 'price_test_id'
            end

            def free_plan
              {
                'planKey' => '', 'platformKey' => '', 'platformProductId' => '', 'alias' => '',
                'period' => '', 'price' => '', 'capabilities' => { 'premium' => false }
              }.merge(free_plan_copy)
            end

            def free_plan_copy
              description = 'Certain features are limited. Upgrade your plan to unlock premium features.'
              fallbacks = { 'title' => 'Free', 'shortDescription' => 'Limited features and usage.',
                            'description' => description }
              fallbacks.each_with_object({}) do |(field, fallback), fields|
                key = "payment.plan.free.#{field}"
                fields[field] = I18n.t(key, default: fallback)
                fields["#{field}Key"] = key
              end
            end

            def monthly_plan(plan_key, platform_key, product_id, price)
              {
                'planKey' => plan_key, 'platformKey' => platform_key, 'platformProductId' => product_id,
                'alias' => 'monthly', 'period' => 'month', 'price' => price, 'autoRenews' => true,
                'title' => I18n.t('payment.plan.monthly.title', default: 'Monthly'),
                'titleKey' => 'payment.plan.monthly.title',
                'description' => I18n.t('payment.plan.premium.description',
                                        default: 'Premium features and unlimited usage.'),
                'descriptionKey' => 'payment.plan.premium.description',
                'capabilities' => { 'premium' => true }
              }
            end

            def yearly_plan(plan_key, platform_key, product_id, price)
              monthly_plan(plan_key, platform_key, product_id, price).merge(
                'alias' => 'yearly', 'period' => 'year',
                'title' => I18n.t('payment.plan.yearly.title', default: 'Yearly'),
                'titleKey' => 'payment.plan.yearly.title',
                'highlightedDescription' => I18n.t('payment.plan.yearly.highlightedDescription',
                                                   default: 'Get one month free, every year.'),
                'highlightedDescriptionKey' => 'payment.plan.yearly.highlightedDescription'
              )
            end
          end
        end

        # Plan lookup and narrowing registration service matching payment/src/planService.ts.
        module PlanService
          module_function

          def find_plan(plan_key) = Plans.plans[plan_key.to_s]

          def find_plan_by_product_id(product_id)
            return nil if product_id.to_s.empty?

            Plans.plans.each_value.find { |plan| matches_product_id?(plan, product_id) }
          end

          def matches_product_id?(plan, product_id)
            return true if !plan['platformProductId'].to_s.empty? && plan['platformProductId'] == product_id

            ids = plan['platformPriceIds']
            ids.is_a?(Array) && ids.include?(product_id)
          end

          def default_plan = Plans.plans['']
          def all_plans = Plans.plans.values

          def register_plans(custom_plans)
            narrowed = custom_plans.to_h { |key, raw| [key.to_s, narrow_plan(Support.normalize_hash(raw))] }
            Plans.register_plans(narrowed)
          end

          def narrow_plan(plan)
            local = base_narrow_plan(plan)
            optional = plan.slice('platformPriceIds', 'autoRenews').compact
            descriptions = plan.slice('shortDescription', 'highlightedDescription')
                               .reject { |_key, value| value.to_s.empty? }
            local.merge(optional, descriptions)
          end

          def base_narrow_plan(plan)
            caps = plan['capabilities'].is_a?(Hash) ? plan['capabilities'].transform_keys(&:to_s) : {}
            fields = %w[planKey platformKey platformProductId price title description].to_h { |key| [key, plan[key]] }
            fields.merge('alias' => allowed_plan_value(plan['alias'], %w[monthly yearly]),
                         'period' => allowed_plan_value(plan['period'], %w[month year]),
                         'capabilities' => { 'premium' => caps['premium'] == true })
          end

          def allowed_plan_value(value, valid) = valid.include?(value) ? value : ''
        end
      end
    end
  end
end
