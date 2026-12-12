# frozen_string_literal: true

require_relative 'catalog'

module Molecule
  module Providers
    module Permissions
      # Use the Ruby Casbin engine for inherited roles, policy files and custom models.
      class CasbinProvider < Catalog
        # The upstream default prints every subject and object on denial.
        module RedactedLog
          private

          def log_request(_values, result)
            ::Casbin::Logger.info("Permission granted: #{result}")
          end
        end

        DEFAULT_MODEL = <<~MODEL
          [request_definition]
          r = sub, act, obj
          [policy_definition]
          p = sub, act, obj
          [role_definition]
          g = _, _
          [policy_effect]
          e = some(where (p.eft == allow))
          [matchers]
          m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act
        MODEL
        SCOPE_ERROR = 'Casbin cannot enforce assignment scopes with this model. Use the custom permissions provider.'

        def initialize(**config)
          super()
          @config = config
        end

        def can(subject, action, resource, _context = nil)
          @lock.synchronize { engine.enforce(subject, action, resource) }
        end

        def assign(subject, role, scope = nil)
          raise SCOPE_ERROR unless scope.nil?

          @lock.synchronize { engine.add_grouping_policy(subject, role) }
          nil
        end

        def revoke(subject, role, scope = nil)
          raise SCOPE_ERROR unless scope.nil?

          @lock.synchronize { engine.remove_grouping_policy(subject, role) }
          nil
        end

        private

        def engine = @engine ||= build_engine

        def build_engine
          require 'stringio'
          require 'casbin-ruby'
          path = @config[:policyPath]
          adapter = @config[:adapter] || (path && ::Casbin::Persist::Adapters::FileAdapter.new(path))
          instance = ::Casbin::Enforcer.new(model, adapter)
          instance.extend(RedactedLog)
          instance.enable_auto_save(false) if path && !@config[:adapter]
          instance
        end

        def model
          return @config[:modelPath] if @config[:modelPath] && !@config[:modelText]

          model = ::Casbin::Model::Model.new
          model.load_model_from_text(@config.fetch(:modelText, DEFAULT_MODEL))
          model
        end

        def roles_for(subject) = engine.get_roles_for_user(subject)

        def policies(name)
          engine.get_filtered_policy(0, name).each_with_index.map do |(_, action, resource), index|
            { id: "policy-#{index}", action:, resource: }
          end
        end

        def cleanup(name)
          engine.remove_filtered_policy(0, name)
          engine.remove_filtered_grouping_policy(1, name)
        end

        def validate_rule(rule)
          return if !rule[:conditions] || rule[:conditions].empty?

          raise 'The casbin permissions bond is RBAC-only and does not enforce ABAC conditions on ' \
                "'#{rule[:action]}'/'#{rule[:resource]}'; registering it would grant the permission " \
                'unconditionally. Use @molecule/api-permissions-custom for conditional permissions.'
        end

        def install(name, rules)
          rules.each { |item| validate_rule(item) }
          missing = rules.map { |item| [name, item[:action], item[:resource]] }.uniq
          missing.reject! { |row| engine.has_policy(*row) }
          engine.add_policies(missing) unless missing.empty?
        end

        def uninstall(name, rule)
          engine.remove_policy(name, rule[:action], rule[:resource])
        end
      end
    end
  end
end
