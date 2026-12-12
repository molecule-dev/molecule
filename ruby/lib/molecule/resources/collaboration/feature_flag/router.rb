# frozen_string_literal: true

require_relative '../router'
require_relative '../validator'
require_relative 'service'

module Molecule
  module Resources
    module Collaboration
      module FeatureFlag
        KEY_RE = /\A[a-zA-Z0-9_.-]+\z/

        # Validation schemas for feature flags and targeting rules.
        module Validation
          module_function

          def parse_create(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('key', required: true, min: 1, max: 120, regex: KEY_RE)
            parser.str('name', required: true, min: 1, max: 255)
            parser.str('project_id', uuid: true)
            parser.enum('flag_type', FLAG_TYPES)
            parse_shared_flag_fields(parser)
            parser.result
          end

          def parse_update(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('name', min: 1, max: 255)
            parser.enum('state', FLAG_STATES)
            parse_shared_flag_fields(parser)
            parser.result
          end

          def parse_shared_flag_fields(parser)
            parser.str('description', max: 2000)
            parser.any('default_value')
            parser.int('rollout_percentage', min: 0, max: 100)
            parser.bool('is_enabled')
            parser.str('environment', min: 1, max: 64)
            parser.int('stale_days', min: 0, max: 32_767)
          end

          def parse_list_query(raw)
            parser = SchemaParser.new(raw || {})
            return parser.result unless parser.valid_object?

            parser.int('page', min: 1, coerce: true, default: 1)
            parser.int('limit', min: 1, max: 200, coerce: true, default: 50)
            parser.str('project_id', uuid: true)
            parser.str('environment', min: 1, max: 64)
            parser.enum('state', FLAG_STATES)
            parser.result
          end

          def parse_rule(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('attribute', required: true, min: 1, max: 120)
            parser.str('operator', required: true, min: 1, max: 40)
            parser.any('value')
            parser.any('serve_value')
            parser.int('priority', min: 0, max: 10_000)
            parser.str('description', max: 2000)
            parser.result
          end
        end

        # Mounts feature-flag HTTP routes onto a Router.
        module Routes
          module_function

          def mount_feature_flag_routes(router)
            mount_flag_reads(router)
            mount_flag_writes(router)
            mount_rule_routes(router)
          end

          def mount_flag_reads(router)
            router.get('/', Validator.validate_query { |q| Validation.parse_list_query(q) }) do |req, res|
              uid = Support.require_user(res)
              res.json(Service.list_flags_for_user(uid, req.query)) if uid
            end
            router.get('/:id') { |req, res| handle_get(req, res) }
          end

          def mount_flag_writes(router)
            router.post('/', Validator.validate_body do |b|
              Validation.parse_create(b)
            end) { |req, res| handle_create(req, res) }
            router.put('/:id', Validator.validate_body do |b|
              Validation.parse_update(b)
            end) { |req, res| handle_update(req, res) }
            router.delete('/:id') { |req, res| handle_delete(req, res) }
          end

          def mount_rule_routes(router)
            router.get('/:id/rules') { |req, res| handle_list_rules(req, res) }
            router.post('/:id/rules', Validator.validate_body do |b|
              Validation.parse_rule(b)
            end) { |req, res| handle_add_rule(req, res) }
            router.delete('/:id/rules/:ruleId') { |req, res| handle_delete_rule(req, res) }
          end

          def handle_create(req, res)
            uid = Support.require_user(res)
            res.status(201).json(Service.create_flag_for_user(uid, req.body)) if uid
          end

          def handle_get(req, res)
            uid = Support.require_user(res)
            return unless uid

            flag = Service.get_flag_for_user(req.param('id'), uid)
            flag ? res.json(flag) : flag_not_found(res)
          end

          def handle_update(req, res)
            uid = Support.require_user(res)
            return unless uid

            flag = Service.update_flag_for_user(req.param('id'), uid, req.body)
            flag ? res.json(flag) : flag_not_found(res)
          end

          def handle_delete(req, res)
            uid = Support.require_user(res)
            return unless uid

            Service.delete_flag_for_user?(req.param('id'), uid) ? res.status(204).finish : flag_not_found(res)
          end

          def handle_list_rules(req, res)
            uid = Support.require_user(res)
            return unless uid

            rules = Service.list_rules_for_flag(req.param('id'), uid)
            rules.nil? ? flag_not_found(res) : res.json(rules)
          end

          def handle_add_rule(req, res)
            uid = Support.require_user(res)
            return unless uid

            rule = Service.add_rule_to_flag(req.param('id'), uid, req.body)
            rule ? res.status(201).json(rule) : flag_not_found(res)
          end

          def handle_delete_rule(req, res)
            uid = Support.require_user(res)
            return unless uid

            ok = Service.delete_rule?(req.param('ruleId'), req.param('id'), uid)
            return res.status(204).finish if ok

            res.status(404).json({ 'error' => I18n.t('rule.notFound', default: 'Rule not found') })
          end

          def flag_not_found(res)
            res.status(404).json({ 'error' => I18n.t('flag.notFound', default: 'Flag not found') })
          end
        end
      end
    end
  end
end
