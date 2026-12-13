# frozen_string_literal: true

require 'json'
require_relative 'mock_server_states'
require_relative 'mock_server_fixtures_synth'

module Molecule
  module Testing
    module MockServer
      # Shopping-cart fixture envelope and endpoint synthesis helpers.
      module CartFixtureBuilder
        module_function

        def add_cart_endpoints(fixture_map, base_path, resource_name, records)
          env = build_cart_envelope(records)
          empty = { 'items' => [], 'subtotal' => 0, 'shipping' => 0, 'tax' => 0, 'total' => 0 }
          fixture_map["GET #{base_path}"] = make_cart_fix('GET', base_path, resource_name, env, empty)
          fixture_map["POST #{base_path}"] = make_cart_fix('POST', base_path, resource_name, env, env)
          add_cart_promo_and_delete(fixture_map, base_path, resource_name, env, empty)
        end

        def add_cart_promo_and_delete(fixture_map, base_path, resource_name, env, empty)
          promo = env.merge('promoApplied' => true, 'discount' => ((env['subtotal'] * 0.1) + 0.5).floor)
          promo_ep = EndpointFixtureBuilder.ep('POST', "#{base_path}/promo", resource_name)
          fixture_map["POST #{base_path}/promo"] = EndpointFixtureBuilder.make_fixture(
            promo_ep, promo, env, { 'error' => 'Invalid promo code' }
          )
          fixture_map["DELETE #{base_path}/:id"] = make_cart_fix('DELETE', "#{base_path}/:id", resource_name, empty,
                                                                 empty)
        end

        def make_cart_fix(method, path, resource_name, success, empty)
          EndpointFixtureBuilder.make_fixture(EndpointFixtureBuilder.ep(method, path, resource_name), success, empty)
        end

        def build_cart_envelope(records)
          subtotal = records.sum { |item| cart_item_subtotal(item) }
          shipping = subtotal.positive? ? 500 : 0
          tax = ((subtotal * 0.08) + 0.5).floor
          {
            'items' => records, 'subtotal' => subtotal, 'shipping' => shipping,
            'tax' => tax, 'total' => subtotal + shipping + tax
          }
        end

        def cart_item_subtotal(item)
          qty = item['quantity'].is_a?(Numeric) ? item['quantity'] : 1
          prod = item['product']
          price = prod.is_a?(Hash) && prod['price'].is_a?(Numeric) ? prod['price'] : 0
          qty * price
        end
      end

      # Endpoint fixture builders for directory pools and scanned handlers.
      module EndpointFixtureBuilder
        ERROR_BODY = { 'error' => 'Internal server error' }.freeze

        module_function

        def build_endpoint_fixture(endpoint, pool)
          report = match_report_fixture(endpoint, pool)
          return report if report
          return single_object_fixture(endpoint, pool) if single_object_endpoint?(endpoint)

          resource_endpoint_fixture(endpoint, pool)
        end

        def match_report_fixture(endpoint, pool)
          reports = pool[:reports]
          return nil unless reports.is_a?(Hash)

          path = States.fetch(endpoint, :path).to_s
          method = States.fetch(endpoint, :method).to_s
          match_named_report(endpoint, reports, path) || match_cart_summary(endpoint, reports, path, method)
        end

        def match_named_report(endpoint, reports, path)
          if (rep = path.match(%r{/reports/(.+)\z})) && reports.key?(rep[1])
            return make_fixture(endpoint, reports[rep[1]], [])
          end

          sf = path.match(%r{/storefront/(.+)\z})
          return nil unless sf && reports.key?("storefront/#{sf[1]}")

          empty = sf[1] == 'categories' ? [] : { 'data' => [] }
          make_fixture(endpoint, reports["storefront/#{sf[1]}"], empty)
        end

        def match_cart_summary(endpoint, reports, path, method)
          return nil unless path.end_with?('/cart') && method == 'GET' && reports.key?('storefront/cart-summary')

          make_fixture(endpoint, reports['storefront/cart-summary'], { 'items' => [], 'subtotal' => 0 })
        end

        def single_object_endpoint?(endpoint)
          hints = States.fetch(endpoint, :responseHints) || {}
          fields = States.fetch(hints, :responseFields)
          States.fetch(endpoint, :method) == 'GET' && States.fetch(hints, :isSingleObject) &&
            fields.is_a?(Array) && !fields.empty?
        end

        def single_object_fixture(endpoint, pool)
          hints = States.fetch(endpoint, :responseHints)
          fields = States.fetch(hints, :responseFields)
          body = SingleObjectSynthesizer.synthesize_single_object(fields, pool[:appType], States.fetch(endpoint, :path))
          make_fixture(endpoint, body, {})
        end

        def resource_endpoint_fixture(endpoint, pool)
          hints = States.fetch(endpoint, :responseHints) || {}
          name = States.fetch(hints, :resourceName).to_s
          records = pool[:resources][name] || pool[:resources]["#{name}s"] || []
          method = States.fetch(endpoint, :method).to_s
          return get_resource_fixture(endpoint, hints, records) if method == 'GET'

          mutate_resource_fixture(endpoint, method, records)
        end

        def get_resource_fixture(endpoint, hints, records)
          path = States.fetch(endpoint, :path).to_s
          return make_fixture(endpoint, records[0] || {}, nil) if single_path?(path)

          if States.fetch(hints, :isPaginated)
            return make_fixture(
              endpoint,
              { 'data' => records, 'total' => records.length, 'page' => 1, 'limit' => 20 },
              { 'data' => [], 'total' => 0, 'page' => 1, 'limit' => 20 }
            )
          end

          make_fixture(endpoint, records, [])
        end

        def single_path?(path)
          path.include?(':id') || path.include?(':itemId') || path.include?(':productId')
        end

        def mutate_resource_fixture(endpoint, method, records)
          return make_fixture(endpoint, nil, nil) if method == 'DELETE'

          fallback = method == 'POST' ? { 'id' => 'new-id' } : { 'id' => 'updated-id' }
          rec = records[0] || fallback
          make_fixture(endpoint, rec, rec)
        end

        def make_fixture(endpoint, success, empty, error = ERROR_BODY)
          { endpoint:, successResponse: success, emptyResponse: empty, errorResponse: error }
        end

        def ep(method, path, resource_name, list: false)
          {
            method:, path:, requiresAuth: true,
            responseHints: { isList: list, isPaginated: false, hasNestedResources: false, resourceName: resource_name }
          }
        end
      end

      # CRUD and report endpoint generators from loaded fixture pools.
      module CrudEndpointGenerator
        module_function

        def add_crud_endpoints(map, name, records)
          base = "/api/#{name}"
          return CartFixtureBuilder.add_cart_endpoints(map, base, name, records) if name == 'cart'

          rec = records[0] || {}
          map["GET #{base}"] = build_ep('GET', base, name, [records, []], list: true)
          map["POST #{base}"] = build_ep('POST', base, name, [rec, rec])
          add_item_endpoints(map, base, name, rec)
        end

        def add_item_endpoints(map, base, name, rec)
          item_path = "#{base}/:id"
          map["GET #{item_path}"] = build_ep('GET', item_path, name, [rec, nil])
          map["PUT #{item_path}"] = build_ep('PUT', item_path, name, [rec, rec])
          map["PATCH #{item_path}"] = build_ep('PATCH', item_path, name, [rec, rec])
          map["DELETE #{item_path}"] = build_ep('DELETE', item_path, name, [nil, nil])
        end

        def build_ep(method, path, name, responses, list: false)
          endpoint = EndpointFixtureBuilder.ep(method, path, name, list:)
          EndpointFixtureBuilder.make_fixture(endpoint, responses[0], responses[1])
        end

        def add_report_endpoints(map, reports)
          reports.each do |key, data|
            path = key.include?('/') ? "/api/#{key}" : "/api/reports/#{key}"
            endpoint = EndpointFixtureBuilder.ep('GET', path, 'reports')
            map["GET #{path}"] = EndpointFixtureBuilder.make_fixture(endpoint, data, data.is_a?(Array) ? [] : {})
          end
        end
      end

      # Directory-based JSON fixture loader with fingerprint-validated cache.
      module AppFixtures
        SUB_ENDPOINT_FILES = %w[reports storefront admin].freeze
        CRUD_SUB_FILES = %w[admin].freeze

        @pool_cache = {}

        class << self
          def load_fixtures_from_directory(fixtures_dir, app_type)
            return nil unless Dir.exist?(fixtures_dir)

            files = Dir.children(fixtures_dir).select { |file| file.end_with?('.json') }
            return nil if files.empty?

            resources = {}
            reports = {}
            files.each { |file| load_single_file(fixtures_dir, file, resources, reports) }
            { appType: app_type, resources:, reports: reports.empty? ? nil : reports }
          end

          def get_app_data_pool(fixtures_dir, app_type)
            key = "#{app_type}\0#{fixtures_dir}"
            fp = fixtures_fingerprint(fixtures_dir)
            cached = @pool_cache[key]
            return cached[:pool] if cached && cached[:fingerprint] == fp

            pool = load_fixtures_from_directory(fixtures_dir, app_type)
            pool ? @pool_cache[key] = { fingerprint: fp, pool: } : @pool_cache.delete(key)
            pool
          end

          def build_fixture_set(app_type, endpoints, fixtures_dir = nil)
            return nil unless fixtures_dir

            pool = get_app_data_pool(fixtures_dir, app_type)
            return nil unless pool

            map = endpoints.each_with_object({}) do |endpoint, acc|
              key = "#{States.fetch(endpoint, :method)} #{States.fetch(endpoint, :path)}"
              acc[key] = EndpointFixtureBuilder.build_endpoint_fixture(endpoint, pool)
            end
            { appType: app_type, endpoints: map }
          end

          def generate_fixtures(fixtures_dir, app_type = nil)
            resolved = app_type || File.basename(fixtures_dir)
            pool = get_app_data_pool(fixtures_dir, resolved)
            return nil unless pool

            map = {}
            pool[:resources].each { |name, recs| CrudEndpointGenerator.add_crud_endpoints(map, name, recs) }
            CrudEndpointGenerator.add_report_endpoints(map, pool[:reports]) if pool[:reports]
            { appType: resolved, endpoints: map }
          end

          private

          def load_single_file(fixtures_dir, file, resources, reports)
            name = File.basename(file, '.json')
            data = parse_fixture_json(File.join(fixtures_dir, file))
            return resources[name] = data if data.is_a?(Array)
            return unless data.is_a?(Hash)

            return ingest_sub_endpoints(name, data, resources, reports) if SUB_ENDPOINT_FILES.include?(name)

            resources[name] = [data]
          end

          def parse_fixture_json(full_path)
            JSON.parse(File.read(full_path, encoding: 'UTF-8'))
          rescue JSON::ParserError => e
            raise StandardError, "Invalid JSON in fixture file #{full_path}: #{e.message}"
          end

          def ingest_sub_endpoints(name, data, resources, reports)
            data.each do |key, val|
              full_key = "#{"#{name}/" unless name == 'reports'}#{key}".sub(%r{\A/}, '')
              if val.is_a?(Array) && CRUD_SUB_FILES.include?(name)
                resources[full_key] = val
              else
                reports[full_key] = val
              end
            end
          end

          def fixtures_fingerprint(fixtures_dir)
            return '' unless Dir.exist?(fixtures_dir)

            json_files = Dir.children(fixtures_dir).select { |f| f.end_with?('.json') }.sort
            json_files.map { |file| file_fingerprint(fixtures_dir, file) }.join('|')
          rescue SystemCallError => e
            "unstable:#{(Time.now.to_f * 1000).to_i}:#{e.message}"
          end

          def file_fingerprint(dir, file)
            stat = File.stat(File.join(dir, file))
            "#{file}:#{(stat.mtime.to_f * 1000).to_i}:#{stat.size}"
          end
        end
      end
    end
  end
end
