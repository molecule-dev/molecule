# frozen_string_literal: true

require 'json'

module Molecule
  module Testing
    module MockServer
      # Balanced-brace and JS object-literal response-shape scanner.
      module BraceScanner
        PAGINATION_KEYS = %w[data total page limit perPage hasMore nextCursor count].freeze

        module_function

        def match_balanced(str, open_idx, open_ch, close_ch)
          state = { depth: 0, quote: nil, idx: open_idx }
          while state[:idx] < str.length
            matched = step_balanced(str, open_idx, open_ch, close_ch, state)
            return matched if matched
          end
          nil
        end

        def step_balanced(str, open_idx, open_ch, close_ch, state)
          char = str[state[:idx]]
          if state[:quote]
            state[:quote] = nil if char == state[:quote]
            state[:idx] += char == '\\' ? 2 : 1
            return nil
          end

          update_balanced_depth(str, open_idx, open_ch, close_ch, state)
        end

        def update_balanced_depth(str, open_idx, open_ch, close_ch, state)
          char = str[state[:idx]]
          if ["'", '"', '`'].include?(char) then state[:quote] = char
          elsif char == open_ch then state[:depth] += 1
          elsif char == close_ch && (state[:depth] -= 1).zero?
            return str[(open_idx + 1)...state[:idx]]
          end
          state[:idx] += 1
          nil
        end

        def parse_top_level_keys(inner)
          split_top_level_segments(inner).filter_map do |seg|
            trimmed = seg.strip
            next if trimmed.empty? || trimmed.start_with?('...')

            match = trimmed.match(/\A([A-Za-z_$][\w$]*)\s*(?::|\z)/)
            match[1] if match
          end
        end

        def split_top_level_segments(inner)
          segments = []
          state = { depth: 0, quote: nil, start: 0, idx: 0 }
          advance_segment_scan(inner, state, segments) while state[:idx] < inner.length
          segments << inner[state[:start]..]
        end

        def advance_segment_scan(inner, state, segments)
          char = inner[state[:idx]]
          if state[:quote]
            state[:quote] = nil if char == state[:quote]
            state[:idx] += char == '\\' ? 2 : 1
            return
          end
          update_depth_or_split(inner, char, state, segments)
          state[:idx] += 1
        end

        def update_depth_or_split(inner, char, state, segments)
          if ["'", '"', '`'].include?(char) then state[:quote] = char
          elsif '{[('.include?(char) then state[:depth] += 1
          elsif '}])'.include?(char) then state[:depth] -= 1
          elsif char == ',' && state[:depth].zero?
            record_segment(inner, state, segments)
          end
        end

        def record_segment(inner, state, segments)
          segments << inner[state[:start]...state[:idx]]
          state[:start] = state[:idx] + 1
        end

        def extract_response_shape(body)
          res = { best: [], is_array: false, is_paginated: false }
          from = 0
          while (idx = body.index('res.json(', from))
            from = idx + 9
            inspect_json_call(body, idx, res)
          end
          { isSingleObject: !res[:best].empty?, responseFields: res[:best],
            isArrayLiteral: res[:is_array], isPaginatedEnvelope: res[:is_paginated] }
        end

        def inspect_json_call(body, idx, res)
          before = body[[0, idx - 60].max...idx]
          return if /\.status\([^)]*\)\s*\.?\s*\z/.match?(before)

          pos = idx + 9
          pos += 1 while pos < body.length && /\s/.match?(body[pos])
          return res[:is_array] = true if body[pos] == '['
          return unless body[pos] == '{'

          classify_json_object(body, pos, res)
        end

        def classify_json_object(body, pos, res)
          inner = match_balanced(body, pos, '{', '}')
          keys = inner ? parse_top_level_keys(inner) : []
          return if keys.empty? || keys == ['error']
          return res[:is_paginated] = true if paginated_keys?(keys)

          res[:best] = keys if keys.length > res[:best].length
        end

        def paginated_keys?(keys)
          keys.include?('data') && keys.all? { |key| PAGINATION_KEYS.include?(key) }
        end
      end

      # Static Zod schema parser for TypeScript handler source files.
      module ZodParser
        ZOD_OBJECT_RE = /const\s+(\w+)\s*=\s*z\.object\(\{([\s\S]*?)\}\)/
        ZOD_FIELD_RE = /(\w+)\s*:\s*z\.(\w+)\(([^)]*)\)([.\w()'"]*)/

        module_function

        def parse_zod_schemas(source)
          schemas = {}
          source.scan(ZOD_OBJECT_RE) do |name, body|
            schemas[name] = { type: 'ZodObject', shape: parse_zod_object_body(body) }
          end
          schemas
        end

        def parse_zod_object_body(body)
          shape = {}
          body.scan(ZOD_FIELD_RE) do |field_name, zod_type, args, chain|
            shape[field_name] = parse_zod_field(zod_type, args, chain.to_s)
          end
          shape
        end

        def parse_zod_field(zod_type, args, chain)
          if chain.include?('.optional()')
            return { type: 'ZodOptional', innerType: parse_zod_field(zod_type, args, chain.sub('.optional()', '')) }
          end
          if chain.include?('.nullable()')
            return { type: 'ZodNullable', innerType: parse_zod_field(zod_type, args, chain.sub('.nullable()', '')) }
          end
          if (def_match = chain.match(/\.default\(([^)]+)\)/))
            return build_default_field(zod_type, args, chain, def_match)
          end

          build_base_zod_field(zod_type, args, parse_constraints(chain))
        end

        def build_default_field(zod_type, args, chain, def_match)
          inner = parse_zod_field(zod_type, args, chain.sub(def_match[0], ''))
          raw = def_match[1]
          default_val = begin
            JSON.parse(raw.tr("'", '"'))
          rescue JSON::ParserError
            raw
          end
          { type: 'ZodDefault', innerType: inner, defaultValue: default_val }
        end

        def parse_constraints(chain)
          constraints = {}
          constraints[:min] = Regexp.last_match(1).to_i if chain =~ /\.min\((\d+)\)/
          constraints[:max] = Regexp.last_match(1).to_i if chain =~ /\.max\((\d+)\)/
          constraints[:positive] = true if chain.include?('.positive()')
          constraints[:int] = true if chain.include?('.int()')
          constraints
        end

        def build_base_zod_field(zod_type, args, constraints)
          case zod_type
          when 'string' then { type: 'ZodString', constraints: }
          when 'number' then { type: 'ZodNumber', constraints: }
          when 'boolean' then { type: 'ZodBoolean' }
          when 'enum' then parse_enum_field(args)
          when 'array' then parse_array_field(args)
          when 'object' then { type: 'ZodObject', shape: {} }
          else { type: 'ZodUnknown' }
          end
        end

        def parse_enum_field(args)
          match = args.match(/\[\s*([^\]]+)\s*\]/)
          return { type: 'ZodEnum', enumValues: [] } unless match

          vals = match[1].split(',').map { |val| val.strip.delete("'\"") }.reject(&:empty?)
          { type: 'ZodEnum', enumValues: vals }
        end

        def parse_array_field(args)
          match = args.match(/z\.(\w+)\(/)
          elem = match ? { type: "Zod#{match[1][0].upcase}#{match[1][1..]}" } : { type: 'ZodUnknown' }
          { type: 'ZodArray', elementType: elem }
        end
      end

      # Workspace template directory path resolver.
      module WorkspaceResolver
        module_function

        def resolve_handlers_path(app_type, workspace_root = nil)
          root = workspace_root || find_workspace_root
          return nil unless root

          candidates = [
            File.join(root, 'mlcl', 'templates', 'apps', app_type, 'api', 'src', 'handlers'),
            File.join(root, 'mlcl', 'templates', 'apps', app_type, 'api', 'handlers')
          ]
          candidates.find { |dir| Dir.exist?(dir) }
        end

        def find_workspace_root
          dir = Dir.pwd
          10.times do
            return dir if Dir.exist?(File.join(dir, 'mlcl')) && Dir.exist?(File.join(dir, 'molecule'))

            parent = File.dirname(dir)
            break if parent == dir

            dir = parent
          end
          nil
        end
      end

      # Static handler directory scanner producing EndpointDefinitions.
      module Scanner
        ROUTER_USE_RE = /router\.use\(\s*['"]([^'"]+)['"]\s*,\s*(\w+)\s*\)/
        ROUTER_METHOD_RE = /router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]\s*,\s*([\s\S]*?)\basync\b/
        VALIDATE_BODY_RE = /validateBody\(\s*(\w+)\s*\)/
        GET_USER_ID_RE = /getUserId\(res\)|res\.locals\.session\??\.\s*userId/
        PAGINATED_RE = /res\.json\(\s*\{\s*data\s*:/

        module_function

        def scan_handlers(handlers_path, app_type)
          return { appType: app_type, endpoints: [], resources: [] } unless Dir.exist?(handlers_path)

          prefix_map = read_prefix_map(handlers_path)
          endpoints = []
          resources = []
          handler_files(handlers_path).each do |file|
            name = File.basename(file, '.ts')
            resources << name unless resources.include?(name)
            scan_file(File.join(handlers_path, file), name, prefix_map, endpoints)
          end
          { appType: app_type, endpoints:, resources: }
        end

        def read_prefix_map(handlers_path)
          index_path = File.join(handlers_path, 'index.ts')
          return {} unless File.exist?(index_path)

          source = File.read(index_path, encoding: 'UTF-8')
          source.scan(ROUTER_USE_RE).each_with_object({}) { |(prefix, var), acc| acc[var] = prefix }
        end

        def handler_files(handlers_path)
          Dir.children(handlers_path).select { |file| file.end_with?('.ts') && file != 'index.ts' }.sort
        end

        def scan_file(file_path, handler_name, prefix_map, endpoints)
          source = File.read(file_path, encoding: 'UTF-8')
          prefix = resolve_prefix(prefix_map, handler_name)
          ctx = {
            source:, handler_name:, prefix:, schemas: ZodParser.parse_zod_schemas(source),
            has_auth: GET_USER_ID_RE.match?(source), is_paginated: PAGINATED_RE.match?(source)
          }
          scan_routes(ctx, endpoints)
        end

        def resolve_prefix(prefix_map, handler_name)
          collapsed = handler_name.delete('-')
          found = prefix_map.find { |var, _| var == handler_name || var == collapsed }
          found ? found[1] : "/#{handler_name}"
        end

        def scan_routes(ctx, endpoints)
          pos = 0
          while (match = ROUTER_METHOD_RE.match(ctx[:source], pos))
            pos = match.end(0)
            endpoints << build_endpoint(ctx, match)
          end
        end

        def build_endpoint(ctx, match)
          method = match[1].upcase
          full_path = resolve_full_path(ctx[:prefix], match[2])
          shape = BraceScanner.extract_response_shape(slice_handler_body(ctx[:source], match))
          paginated = paginated_route?(ctx, method, match[2], shape)
          ep = { method:, path: full_path, requiresAuth: ctx[:has_auth],
                 responseHints: infer_response_hints(method, full_path, ctx, paginated, shape) }
          attach_body_schema(ep, match[3].to_s, ctx[:schemas])
        end

        def attach_body_schema(endpoint, middleware, schemas)
          body_schema = extract_body_schema(middleware, schemas)
          endpoint[:bodySchema] = body_schema if body_schema
          endpoint
        end

        def resolve_full_path(prefix, route_path)
          "#{prefix}#{route_path unless route_path == '/'}".gsub(%r{/{2,}}, '/')
        end

        def paginated_route?(ctx, method, route_path, shape)
          (ctx[:is_paginated] && method == 'GET' && route_path == '/') || shape[:isPaginatedEnvelope]
        end

        def extract_body_schema(middleware, schemas)
          val_match = VALIDATE_BODY_RE.match(middleware)
          val_match ? schemas[val_match[1]] : nil
        end

        def slice_handler_body(source, match)
          after = match.end(0)
          next_idx = source.index(/router\.(?:get|post|put|patch|delete)\(/, after)
          next_idx ? source[match.begin(0)...next_idx] : source[match.begin(0)..]
        end

        def infer_response_hints(method, path, ctx, paginated, shape)
          collection = get_collection_path?(method, path)
          single_obj = collection && !paginated && shape[:isSingleObject]
          hints = {
            isList: collection && !single_obj, isPaginated: paginated,
            hasNestedResources: nested_resources?(ctx[:source]),
            resourceName: report_path?(path) ? 'reports' : ctx[:handler_name], isSingleObject: single_obj
          }
          hints[:responseFields] = shape[:responseFields] if single_obj
          hints
        end

        def get_collection_path?(method, path) = method == 'GET' && !single_id_path?(path) && !report_path?(path)

        def single_id_path?(path) = /:\w*[Ii]d\b/.match?(path)
        def report_path?(path) = path.include?('/reports/') || path.include?('/storefront/')
        def nested_resources?(source) = source.include?('Promise.all') || source.include?('findMany')
      end
    end
  end
end
