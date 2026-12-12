# frozen_string_literal: true

require 'date'
require_relative 'base'

module Molecule
  module Providers
    module OAuth
      # Prefer the verified primary address, retaining the public one if email access is withheld.
      class GitHub < Base
        LABEL = 'GitHub'
        URLS = { 'AUTHORIZE_URL' => 'https://github.com/login/oauth/authorize',
                 'TOKEN_URL' => 'https://github.com/login/oauth/access_token',
                 'USER_URL' => 'https://api.github.com/user',
                 'EMAILS_URL' => 'https://api.github.com/user/emails' }.freeze

        def rejection = 'bad_verification_code'
        def credentials_error = 'OAuth authorize endpoint cannot include credentials'
        def authorization_fields(state) = { state: state, scope: 'read:user user:email' }

        def profile(data, token)
          result = identity(data, :login)
          email = verified_email(token) || present(data[:email])
          result.merge(details(data), email: email, emailVerified: !email.nil?).compact
        end

        private

        def trusted?(row) = row[:verified] == true && present(row[:email])

        def verified_email(token)
          entries = fetch('EMAILS_URL', token)
          raise Error, 'Invalid email list' unless entries.is_a?(Array)

          verified = entries.grep(Hash).select { |row| trusted?(row) }
          choice = verified.find { |row| row[:primary] == true } || verified.first
          choice&.fetch(:email)
        rescue StandardError
          report('getEmails', 'Error')
          nil
        end
      end

      # A valid confirmation timestamp is required before trusting GitLab email.
      class GitLab < Base
        LABEL = 'GitLab'
        URLS = { 'AUTHORIZE_URL' => 'https://gitlab.com/oauth/authorize', 'TOKEN_URL' => 'https://gitlab.com/oauth/token',
                 'USER_URL' => 'https://gitlab.com/api/v4/user' }.freeze
        CONFIRMED = /\A(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?
                     (?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)\z/x

        def authorization_fields(state) = { response_type: 'code', state: state, scope: 'read_user' }
        def missing_config = "#{super}."

        def profile(data, _token)
          result = identity(data, :username)
          email = present(data[:email])
          verified = !email.nil? && confirmed?(data[:confirmed_at])
          result.merge(details(data), email: email, emailVerified: verified).compact
        end

        private

        def confirmed?(value)
          match = CONFIRMED.match(value.to_s)
          return false unless match && !match[1].start_with?('0000')

          Date.valid_date?(*match[1].split('-').map(&:to_i), Date::GREGORIAN)
        end
      end

      # Discord snowflakes are strings. Keep the provider verification flag separate from the address.
      class Discord < Base
        LABEL = 'Discord'
        URLS = { 'AUTHORIZE_URL' => 'https://discord.com/oauth2/authorize',
                 'TOKEN_URL' => 'https://discord.com/api/oauth2/token',
                 'USER_URL' => 'https://discord.com/api/users/@me' }.freeze

        def authorization_fields(state) = { response_type: 'code', scope: 'identify email', state: state }

        def profile(data, _token)
          result = identity(data, :username)
          name = present(data[:global_name]) || present(data[:username])
          email = present(data[:email])
          result.merge(name: name, avatar: avatar(data), email: email,
                       emailVerified: !email.nil? && data[:verified] == true).compact
        end

        private

        def valid_id?(value) = value.is_a?(String) && !value.strip.empty?

        def avatar(data)
          return unless present(data[:avatar])

          "https://cdn.discordapp.com/avatars/#{Molecule::HTTP.encode(data[:id])}/#{Molecule::HTTP.encode(data[:avatar])}.png"
        end
      end
    end
  end
end
