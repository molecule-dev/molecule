# frozen_string_literal: true

module Molecule
  module Providers
    module FeatureFlags
      # Pure targeting-rule and percentage-rollout evaluation matching JS bitwise hashing.
      module Evaluator
        module_function

        def evaluate_flag?(flag, context = nil)
          return false unless flag[:enabled]
          return false if rules_block?(flag[:rules], context)

          user_id = extract_user_id(context)
          return in_percentage?(user_id, flag[:name], flag[:percentage]) if !flag[:percentage].nil? && user_id

          true
        end

        def rules_block?(rules, context)
          rules && !rules.empty? && context && !rules.all? { |rule| evaluate_rule?(rule, context) }
        end

        def evaluate_rule?(rule, context)
          attrs = context[:attributes] || context['attributes'] || {}
          attr_name = fetch_field(rule, :attribute)
          actual = attrs.key?(attr_name.to_sym) ? attrs[attr_name.to_sym] : attrs[attr_name.to_s]
          compare_operator?(fetch_field(rule, :operator), actual, fetch_field(rule, :value))
        end

        def compare_operator?(operator, actual, expected)
          case operator.to_s
          when 'eq' then actual == expected
          when 'neq' then actual != expected
          when 'in', 'notIn' then list_compare?(operator.to_s, actual, expected)
          when 'gt' then numeric_compare?(actual, expected, :>)
          when 'lt' then numeric_compare?(actual, expected, :<)
          else false
          end
        end

        def list_compare?(operator, actual, expected)
          expected.is_a?(Array) && (operator == 'in' ? expected.include?(actual) : !expected.include?(actual))
        end

        def numeric_compare?(actual, expected, operator)
          actual.is_a?(Numeric) && expected.is_a?(Numeric) && actual.public_send(operator, expected)
        end

        def in_percentage?(user_id, flag_name, percentage)
          hash = js_hash("#{user_id}:#{flag_name}")
          (hash.abs % 100) < percentage
        end

        def js_hash(key)
          key.encode('UTF-16LE').unpack('v*').reduce(0) do |acc, code|
            step = ((acc << 5) - acc + code) & 0xFFFF_FFFF
            step >= 0x8000_0000 ? step - 0x1_0000_0000 : step
          end
        end

        def extract_user_id(context)
          return nil unless context.is_a?(Hash)

          val = context[:userId] || context['userId'] || context[:user_id] || context['user_id']
          val.to_s.empty? ? nil : val.to_s
        end

        def fetch_field(hash, key)
          hash.key?(key) ? hash[key] : hash[key.to_s]
        end
      end
    end
  end
end
