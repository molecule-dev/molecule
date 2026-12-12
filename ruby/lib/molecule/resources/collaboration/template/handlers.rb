# frozen_string_literal: true

require_relative '../validator'
require_relative 'service'

module Molecule
  module Resources
    module Collaboration
      module Template
        SLUG_RE = /\A[a-z0-9][a-z0-9\-_]*\z/
        VAR_NAME_RE = /\A[a-zA-Z_][a-zA-Z0-9_]*\z/

        # Validation schemas for template CRUD and instantiation.
        module Validation
          module_function

          def parse_create(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parse_create_core(parser)
            parse_optional_fields(parser)
            parser.result
          end

          def parse_create_core(parser)
            parser.str('resourceType', required: true, min: 1, max: 255)
            parser.str('slug', required: true, min: 1, max: 255, regex: SLUG_RE)
            parser.str('name', required: true, min: 1, max: 255)
            return parser.any('snapshot') if parser.obj.key?('snapshot')

            Validator.add_issue(parser.issues, 'snapshot', 'invalid_type',
                                'Invalid input: expected nonoptional, received undefined')
          end

          def parse_update(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('name', min: 1, max: 255)
            parser.any('snapshot')
            parse_optional_fields(parser)
            parser.result
          end

          def parse_optional_fields(parser)
            parser.str('description', max: 2048, nullable: true)
            obj = parser.obj
            parser.data['variables'] = parse_variables(obj['variables'], parser.issues) if obj.key?('variables')
            parser.data['tags'] = parse_tags(obj['tags'], parser.issues) if obj.key?('tags')
            parser.bool('isPublic')
          end

          def parse_variables(val, issues)
            unless val.is_a?(Array)
              return Validator.add_issue(issues, 'variables', 'invalid_type',
                                         "Invalid input: expected array, received #{Validator.type_of(val)}")
            end

            val.each_with_index.map { |item, idx| parse_variable_item(item, idx, issues) }
          end

          def parse_variable_item(item, idx, issues)
            prefix = "variables.#{idx}"
            unless item.is_a?(Hash)
              return Validator.add_issue(issues, prefix, 'invalid_type',
                                         "Invalid input: expected object, received #{Validator.type_of(item)}")
            end

            parse_variable_fields(item.transform_keys(&:to_s), prefix, issues)
          end

          def parse_variable_fields(var, prefix, issues)
            out = { 'name' => Validator.check_string(issues, "#{prefix}.name", var, 'name',
                                                     min: 1, max: 64, regex: VAR_NAME_RE) }
            parse_variable_extras(var, prefix, issues, out)
            out
          end

          def parse_variable_extras(var, prefix, issues, out)
            if var.key?('defaultValue')
              out['defaultValue'] = check_primitive(issues, "#{prefix}.defaultValue", var['defaultValue'])
            end
            if var.key?('required')
              out['required'] = Validator.check_boolean(issues, "#{prefix}.required", var, 'required')
            end
            return unless var.key?('description')

            out['description'] = Validator.check_string(issues, "#{prefix}.description", var, 'description', max: 512)
          end

          def parse_tags(val, issues)
            unless val.is_a?(Array)
              return Validator.add_issue(issues, 'tags', 'invalid_type',
                                         "Invalid input: expected array, received #{Validator.type_of(val)}")
            end

            val.each_with_index.map do |item, idx|
              Validator.check_string(issues, "tags.#{idx}", { 'v' => item }, 'v', min: 1, max: 64)
            end
          end

          def parse_instantiate(raw)
            obj, issues = Validator.ensure_object(raw.nil? ? {} : raw)
            return { success: false, issues: } unless obj

            data = parse_instantiate_vars(obj, issues)
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_instantiate_vars(obj, issues)
            return {} unless obj.key?('variables')

            vars = obj['variables']
            unless vars.is_a?(Hash)
              Validator.add_issue(issues, 'variables', 'invalid_type',
                                  "Invalid input: expected record, received #{Validator.type_of(vars)}")
              return {}
            end
            mapped = vars.transform_keys(&:to_s).to_h { |k, v| [k, check_primitive(issues, "variables.#{k}", v)] }
            { 'variables' => mapped }
          end

          def check_primitive(issues, field, val)
            return val if val.nil? || val.is_a?(String) || (val.is_a?(Numeric) && val.finite?) || [true,
                                                                                                   false].include?(val)

            Validator.add_issue(issues, field, 'invalid_union', 'Invalid input')
          end
        end

        # HTTP handlers for @molecule/api-resource-template.
        module Handlers
          module_function

          def create(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            parsed = Validation.parse_create(req.body)
            return send_validation_err(res, parsed[:issues]) unless parsed[:success]

            res.status(201).json(Service.create_template(parsed[:data].merge('createdBy' => uid)))
          rescue CodedError => e
            handle_create_error(res, e)
          end

          def handle_create_error(res, err)
            if err.code == 'conflict'
              Support.send_error(res, 409, 'template.error.conflict', 'Template with that slug already exists')
            else
              Support.send_error(res, 500, 'template.error.createFailed', 'Failed to create template')
            end
          end

          def list(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            res.json(Service.list_templates(build_list_query(uid, req.query)))
          end

          def read(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            tpl = Service.get_template(id)
            return send_not_found(res) unless tpl && Engine.can_view_template?(tpl, uid)

            res.json(tpl)
          end

          def update(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            parsed = Validation.parse_update(req.body)
            return send_validation_err(res, parsed[:issues]) unless parsed[:success]

            apply_update(id, uid, parsed[:data], res)
          end

          def apply_update(id, uid, data, res)
            existing = Service.get_template(id)
            return send_not_found(res) unless existing
            return send_forbidden(res) unless Engine.can_edit_template?(existing, uid)

            updated = Service.update_template(id, data)
            updated ? res.json(updated) : send_not_found(res)
          end

          def del(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            existing = Service.get_template(id)
            return send_not_found(res) unless existing
            return send_forbidden(res) unless Engine.can_edit_template?(existing, uid)

            Service.delete_template?(id) ? res.status(204).finish : send_not_found(res)
          end

          def instantiate(req, res)
            uid, id = require_uid_and_id(req, res)
            return unless uid

            parsed = Validation.parse_instantiate(req.body)
            return send_validation_err(res, parsed[:issues]) unless parsed[:success]

            tpl = Service.get_template(id)
            return send_not_found(res) unless tpl && Engine.can_view_template?(tpl, uid)

            res.json(Engine.instantiate_template(tpl, parsed[:data]['variables'] || {}))
          end

          def build_list_query(uid, qry)
            {
              'viewerId' => uid, 'resourceType' => qry['resourceType'],
              'publicOnly' => %w[true 1].include?(qry['publicOnly'].to_s),
              'createdBy' => qry['createdBy'], 'tags' => parse_query_tags(qry['tags']),
              'limit' => Support.clamp_limit(qry['limit'], default: 50, max: 500),
              'offset' => Support.parse_offset(qry['offset'])
            }
          end

          def parse_query_tags(raw)
            return raw if raw.is_a?(Array)
            return nil unless raw.is_a?(String) && !raw.empty?

            raw.split(',').map(&:strip).reject(&:empty?)
          end

          def require_uid_and_id(req, res)
            uid = Support.session_user_id(res)
            return [Support.send_unauthorized(res) && nil, nil] unless uid

            id = req.param('id')
            return [uid, id] unless id.to_s.empty?

            Support.send_error(res, 400, 'template.error.missingId', 'Template ID is required')
            [nil, nil]
          end

          def send_validation_err(res, issues)
            res.status(400).json({ 'error' => Support.format_issues(issues),
                                   'errorKey' => 'template.error.validationFailed' })
          end

          def send_not_found(res) = Support.send_error(res, 404, 'template.error.notFound', 'Template not found')

          def send_forbidden(res)
            Support.send_error(res, 403, 'template.error.forbidden',
                               'You do not have permission to modify this template')
          end
        end
      end
    end
  end
end
