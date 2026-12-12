# frozen_string_literal: true

require 'json'
require 'socket'
require 'uri'
require_relative 'mock_server_fixtures'
require_relative 'mock_server_router'
require_relative 'mock_server_scanner'

module Molecule
  module Testing
    module MockServer
      # Fixture set builder combining directory fixtures and scanner enrichment.
      module FixtureSetBuilder
        module_function

        def build_mock_fixture_set(config)
          custom = States.fetch(config, :customFixtures)
          return custom if custom

          app_type = States.fetch(config, :appType).to_s
          fixtures_path = resolve_required_fixtures_path(config, app_type)
          fixtures = load_generated_fixtures(fixtures_path, app_type)
          enrich_from_handlers(fixtures, config, app_type, fixtures_path)
          fixtures
        end

        def resolve_required_fixtures_path(config, app_type)
          path = States.fetch(config, :fixturesPath) || resolve_fixtures_path(app_type)
          return path if path

          raise StandardError,
                "No fixture data available for app type: #{app_type}. Pass fixturesPath " \
                "(a directory of *.json fixture files, e.g. './api/fixtures'). " \
                "Resolving by appType alone looks up mlcl/templates/apps/#{app_type}/api/fixtures/ " \
                'and only works inside the molecule workspace — in a scaffolded project, fixturesPath is required.'
        end

        def load_generated_fixtures(fixtures_path, app_type)
          generated = AppFixtures.generate_fixtures(fixtures_path, app_type)
          return generated if generated

          raise StandardError,
                "No fixture data available at path: #{fixtures_path} — " \
                'the directory is missing or contains no *.json fixture files.'
        end

        def enrich_from_handlers(fixtures, config, app_type, fixtures_path)
          handlers_path = States.fetch(config, :handlersPath) || WorkspaceResolver.resolve_handlers_path(app_type)
          return unless handlers_path

          scan = Scanner.scan_handlers(handlers_path, app_type)
          scanned = AppFixtures.build_fixture_set(app_type, scan[:endpoints], fixtures_path)
          merge_scanned(fixtures[:endpoints], scanned[:endpoints]) if scanned
        rescue StandardError
          nil
        end

        def merge_scanned(dir_map, scanned_map)
          scanned_map.each do |key, fixture|
            nk = normalize_key(key)
            if !dir_map.key?(nk)
              dir_map[nk] = fixture
            elsif States.fetch(States.fetch(fixture, :endpoint), :responseHints)&.dig(:isPaginated)
              rewrap_paginated(dir_map[nk])
            end
          end
        end

        def normalize_key(key)
          key.sub(%r{\A(\w+) (?!/api/)/}, '\1 /api/')
        end

        def rewrap_paginated(dir_fixture)
          arr = dir_fixture[:successResponse]
          return unless arr.is_a?(Array)

          dir_fixture[:successResponse] = { 'data' => arr, 'total' => arr.length }
          dir_fixture[:emptyResponse] = { 'data' => [], 'total' => 0 }
          dir_fixture[:endpoint][:responseHints][:isPaginated] = true
        end

        def resolve_fixtures_path(app_type)
          root = WorkspaceResolver.find_workspace_root
          return nil unless root

          candidate = File.join(root, 'mlcl', 'templates', 'apps', app_type, 'api', 'fixtures')
          Dir.exist?(candidate) ? candidate : nil
        end
      end

      # Minimal HTTP/1.1 parser and writer for loopback MockServer.
      module HttpWire
        STATUS_TEXT = {
          200 => 'OK', 201 => 'Created', 204 => 'No Content',
          400 => 'Bad Request', 401 => 'Unauthorized', 404 => 'Not Found', 500 => 'Internal Server Error'
        }.freeze

        CORS_HEADERS = {
          'Access-Control-Allow-Origin' => '*',
          'Access-Control-Allow-Methods' => 'GET, POST, PUT, DELETE, OPTIONS, PATCH',
          'Access-Control-Allow-Headers' => 'Content-Type, Authorization, X-Mock-State, X-Mock-Delay, X-Mock-Status',
          'Access-Control-Max-Age' => '86400'
        }.freeze

        module_function

        def read_request(socket)
          line = socket.gets
          return nil unless line

          method, target = line.strip.split(' ', 3)
          headers = read_headers(socket)
          len = headers['content-length'].to_i
          body = len.positive? ? socket.read(len).to_s : ''
          path, query = parse_target(target.to_s)
          { method: method.to_s.upcase, path:, query:, headers:, body: }
        end

        def read_headers(socket)
          headers = {}
          while (line = socket.gets)
            stripped = line.strip
            break if stripped.empty?

            name, val = stripped.split(':', 2)
            headers[name.downcase] = val.to_s.strip if name
          end
          headers
        end

        def parse_target(target)
          path, qs = target.split('?', 2)
          query = {}
          URI.decode_www_form(qs.to_s).each do |key, val|
            query[key] = query.key?(key) ? Array(query[key]) + [val] : val
          end
          [path.to_s, query]
        rescue ArgumentError
          [path.to_s, {}]
        end

        def write_response(socket, status, headers, body_str)
          payload = body_str ? body_str.b : ''.b
          all_headers = CORS_HEADERS.merge(headers).merge(
            'Content-Length' => payload.bytesize.to_s, 'Connection' => 'close'
          )
          reason = STATUS_TEXT.fetch(status, 'OK')
          header_lines = all_headers.map { |k, v| "#{k}: #{v}\r\n" }.join
          head = "HTTP/1.1 #{status} #{reason}\r\n#{header_lines}\r\n"
          socket.write(head + payload)
        end
      end

      # Request dispatch and state-override helpers included into ServerInstance.
      module ServerDispatch
        private

        def dispatch(socket, req)
          return HttpWire.write_response(socket, 204, {}, nil) if req[:method] == 'OPTIONS'
          return send_health(socket) if req[:method] == 'GET' && req[:path] == '/health'
          return dispatch_api(socket, req) if req[:path] == '/api' || req[:path].start_with?('/api/')

          not_found = JSON.generate({ error: 'Not found' })
          HttpWire.write_response(socket, 404, { 'Content-Type' => 'application/json' }, not_found)
        end

        def send_health(socket)
          body = JSON.generate({ status: 'ok', appType: @app_type, endpoints: @fixtures[:endpoints].length })
          HttpWire.write_response(socket, 200, { 'Content-Type' => 'application/json' }, body)
        end

        def dispatch_api(socket, req)
          parsed = States.parse_request_state(req[:query], req[:headers], current_default)
          extra = parsed[:invalid_state] ? { 'X-Mock-Invalid-State' => parsed[:invalid_state] } : {}
          match = Router.match_fixture_route(@routes, req[:method], req[:path])
          return send_unmatched(socket, req[:method], parsed[:state], extra) unless match

          send_matched(socket, match[:route], parsed[:state], extra)
        end

        def send_matched(socket, route, req_state, extra)
          state = effective_state(route[:key], req_state)
          States.apply_delay(state)
          send_fixture(socket, Router.fixture_response(route[:fixture], route[:method], state), extra)
        end

        def send_unmatched(socket, method, req_state, extra)
          resp = Router.unmatched_fixture_response(method, req_state)
          send_fixture(socket, resp, extra.merge('X-Mock-Unmatched' => 'true'))
        end

        def send_fixture(socket, resp, extra)
          return HttpWire.write_response(socket, resp[:status], extra, nil) if resp[:body].nil?

          HttpWire.write_response(
            socket, resp[:status], extra.merge('Content-Type' => 'application/json'), JSON.generate(resp[:body])
          )
        end

        def current_default
          @mutex.synchronize { @default_state.dup }
        end

        def effective_state(key, req_state)
          api_key = key.sub(%r{ /}, ' /api/').sub(' /api/api/', ' /api/')
          bare_key = key.sub(%r{ /api/}, ' /')
          override = @mutex.synchronize { @overrides[key] || @overrides[api_key] || @overrides[bare_key] }
          override ? req_state.merge(override) : req_state
        end
      end

      # Loopback HTTP mock server with runtime state and delay controls.
      class ServerInstance
        include ServerDispatch

        attr_reader :port, :host, :app_type, :fixtures

        def initialize(config)
          @app_type = States.fetch(config, :appType).to_s
          @host = States.fetch(config, :host) || '127.0.0.1'
          @default_delay = States.fetch(config, :defaultDelay) || 0
          @fixtures = FixtureSetBuilder.build_mock_fixture_set(config)
          @routes = Router.compile_fixture_routes(@fixtures[:endpoints])
          @overrides = (States.fetch(config, :endpointStates) || {}).dup
          @default_state = { state: States.fetch(config, :defaultState) || 'success', delay: @default_delay }
          @mutex = Mutex.new
          start_listener(States.fetch(config, :port) || 4000)
        end

        def set_state(endpoint_key, state)
          @mutex.synchronize { @overrides[endpoint_key] = state }
        end

        def clear_state(endpoint_key)
          @mutex.synchronize { @overrides.delete(endpoint_key) }
        end

        def default_state=(state)
          @mutex.synchronize { @default_state = { state:, delay: @default_delay } }
        end

        def close
          @closed = true
          @tcp&.close
          @thread&.join(2)
        rescue IOError
          nil
        end

        private

        def start_listener(requested_port)
          @tcp = TCPServer.new(@host, requested_port)
          @port = @tcp.addr[1]
          @closed = false
          @thread = Thread.new { accept_loop }
        end

        def accept_loop
          until @closed
            client = @tcp.accept
            Thread.new(client) { |sock| handle_client(sock) }
          end
        rescue IOError, Errno::EBADF
          nil
        end

        def handle_client(socket)
          req = HttpWire.read_request(socket)
          dispatch(socket, req) if req
        rescue StandardError
          nil
        ensure
          socket.close unless socket.closed?
        end
      end
    end
  end
end
