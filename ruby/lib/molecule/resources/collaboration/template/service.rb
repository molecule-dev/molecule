# frozen_string_literal: true

require_relative '../support'

module Molecule
  module Resources
    module Collaboration
      module Template
        TABLE = 'resource-templates'
        MAX_LIST_LIMIT = 500
        PLACEHOLDER_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "resource-templates" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "resourceType" VARCHAR(255) NOT NULL,
            "slug" VARCHAR(255) NOT NULL,
            "name" VARCHAR(255) NOT NULL,
            "description" TEXT,
            "snapshot" JSONB NOT NULL,
            "variables" JSONB NOT NULL DEFAULT '[]'::jsonb,
            "tags" JSONB NOT NULL DEFAULT '[]'::jsonb,
            "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" >= 1),
            "isPublic" BOOLEAN NOT NULL DEFAULT FALSE,
            "createdBy" UUID,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE ("resourceType", "slug")
          );
          CREATE INDEX IF NOT EXISTS "idx_resource_templates_creator" ON "resource-templates" ("createdBy");
          CREATE INDEX IF NOT EXISTS "idx_resource_templates_public" ON "resource-templates" ("isPublic");
        SQL

        # Pure snapshot substitution and visibility predicates.
        module Engine
          module_function

          def can_view_template?(template, user_id)
            return true if template['isPublic']
            return false unless user_id

            template['createdBy'] == user_id
          end

          alias can_view_template can_view_template?

          def can_edit_template?(template, user_id)
            return false unless user_id

            template['createdBy'] == user_id
          end

          alias can_edit_template can_edit_template?

          def substitute_string(input, variables, missing = [])
            vars = Support.normalize_hash(variables)
            input.gsub(PLACEHOLDER_RE) do |match|
              name = Regexp.last_match(1)
              unless vars.key?(name)
                missing << name unless missing.include?(name)
                next match
              end
              val = vars[name]
              val.nil? ? '' : val.to_s
            end
          end

          def substitute(value, variables, missing = [])
            case value
            when String then substitute_string(value, variables, missing)
            when Array then value.map { |item| substitute(item, variables, missing) }
            when Hash then value.transform_values { |item| substitute(item, variables, missing) }
            else value
            end
          end

          def merge_variable_values(declared, supplied = {})
            merged = {}
            Array(declared).each do |raw|
              decl = Support.normalize_hash(raw)
              merged[decl['name']] = decl['defaultValue'] if decl.key?('defaultValue')
            end
            Support.normalize_hash(supplied).each { |k, v| merged[k] = v }
            merged
          end

          def instantiate_template(template, variables = {})
            tpl = Support.normalize_hash(template)
            declared = Array(tpl['variables'])
            resolved = merge_variable_values(declared, variables)
            missing = []
            payload = substitute(tpl['snapshot'], resolved, missing)
            collect_missing_required(declared, resolved, missing)
            { 'payload' => payload, 'resolvedVariables' => resolved, 'missingVariables' => missing }
          end

          def collect_missing_required(declared, resolved, missing)
            declared.each do |raw|
              decl = Support.normalize_hash(raw)
              name = decl['name']
              next unless decl['required'] && resolved[name].nil? && !missing.include?(name)

              missing << name
            end
          end
        end

        # DataStore CRUD and visibility-scoped listing for templates.
        module Service
          module_function

          def create_template(input)
            data = Support.normalize_hash(input)
            existing = get_template_by_slug(data['resourceType'], data['slug'])
            raise CodedError.new('conflict', 'template already exists') if existing

            Database.create(TABLE, build_create_attrs(data))[:data]
          end

          def build_create_attrs(data)
            {
              resourceType: data['resourceType'], slug: data['slug'], name: data['name'],
              description: data['description'], snapshot: data['snapshot'],
              variables: data['variables'] || [], tags: data['tags'] || [],
              version: 1, isPublic: data['isPublic'] || false, createdBy: data['createdBy']
            }
          end

          def update_template(id, patch)
            existing = get_template(id)
            return nil unless existing

            updates = build_patch_attrs(Support.normalize_hash(patch))
            return existing if updates.empty?

            updates[:version] = (existing['version'] || 1) + 1
            Database.update_by_id(TABLE, id, updates)[:data]
          end

          def build_patch_attrs(patch)
            %w[name description snapshot variables tags isPublic].each_with_object({}) do |k, acc|
              acc[k.to_sym] = patch[k] if patch.key?(k)
            end
          end

          def get_template(id)
            Database.find_one(TABLE, [{ field: 'id', operator: '=', value: id }])
          end

          def get_template_by_slug(resource_type, slug)
            Database.find_one(TABLE, [{ field: 'resourceType', operator: '=', value: resource_type },
                                      { field: 'slug', operator: '=', value: slug }])
          end

          def list_templates(query = {})
            q = Support.normalize_hash(query)
            limit = (q['limit'] || 50).clamp(1, MAX_LIST_LIMIT)
            offset = q['offset'] || 0
            merged = filter_and_sort(fetch_visible_rows(q, limit, offset), q['tags'])
            { 'data' => merged.slice(offset, limit) || [], 'total' => merged.length, 'limit' => limit,
              'offset' => offset }
          end

          def fetch_visible_rows(query, limit, offset)
            base = build_base_where(query)
            fetch_limit = [limit + offset, 200].max
            order = [{ field: 'createdAt', direction: 'desc' }]
            sets = [Database.find_many(TABLE, where: base + [{ field: 'isPublic', operator: '=', value: true }],
                                              orderBy: order, limit: fetch_limit, offset: 0)]
            if include_own_rows?(query)
              own_where = base + [{ field: 'createdBy', operator: '=', value: query['viewerId'] }]
              sets << Database.find_many(TABLE, where: own_where, orderBy: order, limit: fetch_limit, offset: 0)
            end
            dedupe_rows(sets)
          end

          def build_base_where(query)
            where = []
            where << { field: 'resourceType', operator: '=', value: query['resourceType'] } if query['resourceType']
            where << { field: 'createdBy', operator: '=', value: query['createdBy'] } if query['createdBy']
            where
          end

          def include_own_rows?(query)
            return false if query['publicOnly'] || !query['viewerId']

            query['createdBy'].nil? || query['createdBy'] == query['viewerId']
          end

          def dedupe_rows(sets)
            by_id = {}
            sets.each { |rows| rows.each { |row| by_id[row['id']] = row } }
            by_id.values
          end

          def filter_and_sort(rows, tags)
            filtered = filter_by_tags(rows, tags)
            filtered.sort { |a, b| b['createdAt'].to_s <=> a['createdAt'].to_s }
          end

          def filter_by_tags(rows, tags)
            return rows unless tags.is_a?(Array) && !tags.empty?

            tag_set = tags.to_set
            rows.select { |row| row['tags'].is_a?(Array) && row['tags'].any? { |tag| tag_set.include?(tag) } }
          end

          def delete_template?(id)
            Database.delete_many(TABLE, [{ field: 'id', operator: '=', value: id }])[:affected].to_i.positive?
          end

          alias delete_template delete_template?

          def instantiate_by_id(id, variables = {})
            tpl = get_template(id)
            tpl ? Engine.instantiate_template(tpl, variables) : nil
          end
        end
      end
    end
  end
end
