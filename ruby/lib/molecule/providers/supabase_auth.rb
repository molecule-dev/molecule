# frozen_string_literal: true

require 'json'
require_relative '../http'

module Molecule
  module Providers
    # Minimal Supabase Auth client implementing GoTrue /auth/v1/user JWT verification.
    class SupabaseAuthApi
      def initialize(url, api_key)
        @auth_url = "#{url.chomp('/')}/auth/v1"
        @api_key = api_key
      end

      def get_user(jwt)
        headers = { 'apikey' => @api_key, 'Authorization' => "Bearer #{jwt}" }
        res = Molecule::HTTP.get("#{@auth_url}/user", headers:, responseType: 'text')
        user = JSON.parse(res.fetch(:data), symbolize_names: true)
        { data: { user: }, error: nil }
      rescue StandardError => e
        { data: { user: nil }, error: e }
      end
    end

    # Lazy Supabase client wrapper exposing auth verification and connection metadata.
    class SupabaseClient
      attr_reader :url, :api_key, :auth

      def initialize(url, api_key)
        @url = url
        @api_key = api_key
        @auth = SupabaseAuthApi.new(url, api_key)
      end
    end

    # External authentication provider backed by Supabase GoTrue for @molecule/api-external-auth-supabase.
    class SupabaseAuth
      @settings = {}
      @anon_client = nil
      @service_client = nil

      class << self
        def configure(settings)
          @settings = @settings.merge(settings.transform_keys(&:to_sym))
          @anon_client = nil
          @service_client = nil
        end

        def reset
          @settings = {}
          @anon_client = nil
          @service_client = nil
        end

        def resolve_settings
          {
            url: first_defined(@settings[:url], env('SUPABASE_URL'), env('VITE_SUPABASE_URL')),
            anonKey: first_defined(@settings[:anonKey], env('SUPABASE_ANON_KEY'),
                                   env('VITE_SUPABASE_ANON_KEY'), env('VITE_SUPABASE_PUBLISHABLE_KEY')),
            serviceRoleKey: first_defined(@settings[:serviceRoleKey], env('SUPABASE_SERVICE_ROLE_KEY'))
          }
        end

        def service_role?
          !resolve_settings[:serviceRoleKey].to_s.empty?
        end
        alias has_service_role? service_role?

        def anon_client
          return @anon_client if @anon_client

          url, key = resolve_settings.values_at(:url, :anonKey)
          raise missing_anon_error(url, key) if url.to_s.empty? || key.to_s.empty?

          @anon_client = SupabaseClient.new(url, key)
        end

        def service_client
          return @service_client if @service_client

          url, key = resolve_settings.values_at(:url, :serviceRoleKey)
          raise_missing_service!(url, key)
          @service_client = SupabaseClient.new(url, key)
        end

        private

        def env(key) = ENV.fetch(key, nil)

        def first_defined(*values) = values.find { |val| !val.nil? }

        def missing_anon_error(url, key)
          missing = []
          missing << 'SUPABASE_URL (or VITE_SUPABASE_URL)' if url.to_s.empty?
          missing << 'SUPABASE_ANON_KEY (or VITE_SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY)' if key.to_s.empty?
          "@molecule/api-supabase is not configured: missing #{missing.join(' and ')}. " \
            'Set the env var(s) in the Environment panel or call configureSupabase({ url, anonKey }).'
        end

        def raise_missing_service!(url, key)
          if key.to_s.empty?
            raise 'SUPABASE_SERVICE_ROLE_KEY is not connected. ' \
                  'Ask the user to add it in the Environment panel — never assume it exists.'
          end

          return unless url.to_s.empty?

          raise '@molecule/api-supabase is not configured: missing SUPABASE_URL (or VITE_SUPABASE_URL). ' \
                'Set the env var in the Environment panel or call configureSupabase({ url }).'
        end
      end

      def verify_user_token(token)
        return nil if token.to_s.empty?

        client = self.class.anon_client
        fetch_verified_user(client, token)
      end

      private

      def fetch_verified_user(client, token)
        extract_user(client.auth.get_user(token))
      rescue StandardError
        nil
      end

      def extract_user(result)
        user = result.dig(:data, :user)
        return nil if result[:error] || !user.is_a?(Hash) || !user[:id].is_a?(String) || user[:id].empty?

        out = { userId: user[:id] }
        out[:email] = user[:email] if user[:email].is_a?(String)
        out
      end
    end
  end
end
