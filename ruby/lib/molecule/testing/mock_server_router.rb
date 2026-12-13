# frozen_string_literal: true

require 'uri'
require_relative 'mock_server_states'

module Molecule
  module Testing
    module MockServer
      # Express-style route path compiler producing parameter names and regexps.
      module RouteCompiler
        IDENT_RE = /\A[A-Za-z_$][\w$]*/
        ESCAPE_RE = /[.+?^$|()\[\]\\]/

        module_function

        def to_api_path(path)
          str = path.to_s
          str.start_with?('/api') ? str : "/api#{str}"
        end

        def param_count(path)
          path.to_s.split('/').count { |seg| seg.start_with?(':') }
        end

        def compile_route_path(path)
          param_names = []
          source = build_pattern_source(path.to_s, param_names)
          trimmed = source.end_with?('/') && source.length > 1 ? source[0...-1] : source
          { pattern: Regexp.new("\\A#{trimmed}/?\\z", Regexp::IGNORECASE), paramNames: param_names }
        end

        def build_pattern_source(path, param_names)
          source = +''
          idx = 0
          idx = append_route_char(path, idx, source, param_names) while idx < path.length
          source
        end

        def append_route_char(path, idx, source, param_names)
          char = path[idx]
          if %w[: *].include?(char) && (name = IDENT_RE.match(path[(idx + 1)..])&.to_s)
            param_names << name
            source << (char == ':' ? '([^/]+?)' : '(.+?)')
            return idx + 1 + name.length
          end
          source << translate_literal_char(char)
          idx + 1
        end

        def translate_literal_char(char)
          return '(?:' if char == '{'
          return ')?' if char == '}'

          char.gsub(ESCAPE_RE) { |sym| "\\#{sym}" }
        end
      end

      # Shared Express-compatible fixture route matcher and serializer.
      module Router
        module_function

        def to_api_path(path) = RouteCompiler.to_api_path(path)
        def param_count(path) = RouteCompiler.param_count(path)
        def compile_route_path(path) = RouteCompiler.compile_route_path(path)

        def compile_fixture_routes(entries)
          pairs = entries.is_a?(Hash) ? entries.to_a : entries
          compiled = pairs.each_with_index.map { |(key, fixture), idx| compile_entry(key, fixture, idx) }
          compiled.sort_by { |count, idx, _| [count, idx] }.map(&:last)
        end

        def compile_entry(key, fixture, idx)
          ep = States.fetch(fixture, :endpoint)
          path = to_api_path(States.fetch(ep, :path))
          comp = compile_route_path(path)
          route = { key:, method: States.fetch(ep, :method).to_s.upcase, path:,
                    pattern: comp[:pattern], paramNames: comp[:paramNames], fixture: }
          [param_count(path), idx, route]
        end

        def match_fixture_route(routes, method, pathname)
          upper = method.to_s.upcase
          routes.each do |route|
            next unless route[:method] == upper

            match = route[:pattern].match(pathname.to_s)
            next unless match

            return { route:, params: extract_params(route[:paramNames], match) }
          end
          nil
        end

        def extract_params(names, match)
          names.each_with_index.with_object({}) do |(name, idx), acc|
            raw = match[idx + 1]
            next if raw.nil?

            acc[name] = decode_param(raw)
          end
        end

        def decode_param(raw)
          URI.decode_uri_component(raw)
        rescue ArgumentError
          raw
        end

        def fixture_response(fixture, method, state)
          status = States.get_status_code(state, method)
          body = States.get_response_body(state, method, fixture)
          { status:, body: status == 204 ? nil : body }
        end

        def unmatched_fixture_response(method, state = nil)
          st = state ? States.fetch(state, :state).to_s : ''
          return { status: 500, body: { 'error' => 'Internal server error' } } if st == 'error'
          return { status: 401, body: { 'error' => 'Unauthorized' } } if st == 'unauthorized'

          upper = method.to_s.upcase
          return { status: 200, body: [] } if upper == 'GET'
          return { status: 204, body: nil } if upper == 'DELETE'

          { status: 200, body: {} }
        end

        def serialize_fixture_set(set)
          endpoints = States.fetch(set, :endpoints)
          pairs = endpoints.is_a?(Hash) ? endpoints.to_a : endpoints
          serialized = pairs.map { |key, fixture| [key, serialize_fixture(fixture)] }
          { 'appType' => States.fetch(set, :appType), 'endpoints' => serialized }
        end

        def serialize_fixture(fixture)
          ep = States.fetch(fixture, :endpoint)
          {
            'endpoint' => { 'method' => States.fetch(ep, :method), 'path' => States.fetch(ep, :path) },
            'successResponse' => States.fetch(fixture, :successResponse),
            'emptyResponse' => States.fetch(fixture, :emptyResponse),
            'errorResponse' => States.fetch(fixture, :errorResponse)
          }
        end
      end
    end
  end
end
