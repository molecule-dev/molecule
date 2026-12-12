# frozen_string_literal: true

require_relative 'mock_server_seed'
require_relative 'mock_server_semantic_pools'
require_relative 'mock_server_semantic'
require_relative 'mock_server_walker'
require_relative 'mock_server_fixtures_synth'
require_relative 'mock_server_fixtures'
require_relative 'mock_server_states'
require_relative 'mock_server_router'
require_relative 'mock_server_scanner'
require_relative 'mock_server_http'
require_relative 'mock_server_fetch'

module Molecule
  module Testing
    # Deterministic mock API server, fixture generators, route matcher, and scanner.
    module MockServer
      FIXTURE_NOW = Seed::FIXTURE_NOW
      DEFAULT_SEMANTIC_RULES = Semantic::DEFAULT_SEMANTIC_RULES
      DEFAULT_STATES = States::DEFAULT_STATES
      MAX_MOCK_DELAY_MS = States::MAX_MOCK_DELAY_MS
      DEFAULT_FIXTURE_AUTH_ENDPOINTS = FixtureFetchHelpers::DEFAULT_FIXTURE_AUTH_ENDPOINTS

      module_function

      def create_seeded_random(seed) = Seed.create_seeded_random(seed)
      def seed_from_path(app_type, path) = Seed.seed_from_path(app_type, path)
      def pick(rng, arr) = Seed.pick(rng, arr)
      def random_int(rng, min, max) = Seed.random_int(rng, min, max)
      def random_dollars(rng, min, max) = Seed.random_dollars(rng, min, max)
      def recent_date(rng, days_back = 90) = Seed.recent_date(rng, days_back)
      def future_date(rng, days_ahead = 365) = Seed.future_date(rng, days_ahead)
      def seeded_uuid(rng) = Seed.seeded_uuid(rng)

      def apply_semantic_rules(field_name, rng, index, rules = DEFAULT_SEMANTIC_RULES)
        Semantic.apply_semantic_rules(field_name, rng, index, rules)
      end

      def walk_schema(schema, field_name, rng, index) = ZodWalker.walk_schema(schema, field_name, rng, index)
      def generate_record(schema, rng, index) = ZodWalker.generate_record(schema, rng, index)

      def generate_records(schema, count, app_type, path, config = nil)
        ZodWalker.generate_records(schema, count, app_type, path, config)
      end

      def load_fixtures_from_directory(fixtures_dir, app_type)
        AppFixtures.load_fixtures_from_directory(fixtures_dir, app_type)
      end

      def get_app_data_pool(fixtures_dir, app_type) = AppFixtures.get_app_data_pool(fixtures_dir, app_type)

      def build_fixture_set(app_type, endpoints, fixtures_dir = nil)
        AppFixtures.build_fixture_set(app_type, endpoints, fixtures_dir)
      end

      def generate_fixtures(fixtures_dir, app_type = nil) = AppFixtures.generate_fixtures(fixtures_dir, app_type)

      def get_status_code(state, method) = States.get_status_code(state, method)
      def get_response_body(state, method, fixture) = States.get_response_body(state, method, fixture)
      def parse_state(state_str) = States.parse_state(state_str)
      def apply_delay(state) = States.apply_delay(state)

      def to_api_path(path) = Router.to_api_path(path)
      def param_count(path) = Router.param_count(path)
      def compile_route_path(path) = Router.compile_route_path(path)
      def compile_fixture_routes(entries) = Router.compile_fixture_routes(entries)
      def match_fixture_route(routes, method, pathname) = Router.match_fixture_route(routes, method, pathname)
      def fixture_response(fixture, method, state) = Router.fixture_response(fixture, method, state)
      def unmatched_fixture_response(method, state = nil) = Router.unmatched_fixture_response(method, state)
      def serialize_fixture_set(set) = Router.serialize_fixture_set(set)

      def scan_handlers(handlers_path, app_type) = Scanner.scan_handlers(handlers_path, app_type)

      def resolve_handlers_path(app_type, workspace_root = nil)
        WorkspaceResolver.resolve_handlers_path(app_type, workspace_root)
      end

      def build_mock_fixture_set(config) = FixtureSetBuilder.build_mock_fixture_set(config)
      def create_mock_server(config) = ServerInstance.new(config)
      def default_persona(fixtures) = FixtureFetchHelpers.default_persona(fixtures)
      def create_fixture_fetch(options, real_fetch = nil) = FixtureFetchClient.new(options, real_fetch)
    end
  end
end
