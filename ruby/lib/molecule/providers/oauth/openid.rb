# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module OAuth
      # OpenID Connect profiles are keyed by sub. Email verification requires an explicit Boolean.
      class OpenID < Base
        def authorization_fields(state) = { response_type: 'code', scope: 'openid profile email', state: state }

        def profile(data, _token)
          subject = subject_id(data)
          email = present(data[:email])
          name = display_name(data)
          { username: "#{handle(email, name, subject)}@#{server_name}", name: name, avatar: avatar(data),
            email: email, emailVerified: !email.nil? && data[:email_verified] == true,
            oauthId: subject, oauthServer: server_name, oauthData: data }.compact
        end

        private

        def subject_id(data)
          subject = data[:sub]
          unless subject.is_a?(String) && !subject.strip.empty?
            raise Error,
                  "#{self.class::LABEL} profile has no valid user ID"
          end

          subject
        end

        def handle(email, _name, subject) = email || subject
        def avatar(data) = present(data[:picture])

        def display_name(data)
          parts = [data[:given_name], data[:family_name]].filter_map { |part| present(part) }
          present(data[:name]) || present(parts.join(' ').strip)
        end
      end

      # LinkedIn excludes the PKCE fields in both halves of this flow.
      class LinkedIn < OpenID
        LABEL = 'LinkedIn'
        URLS = { 'AUTHORIZE_URL' => 'https://www.linkedin.com/oauth/v2/authorization',
                 'TOKEN_URL' => 'https://www.linkedin.com/oauth/v2/accessToken',
                 'USER_URL' => 'https://api.linkedin.com/v2/userinfo' }.freeze

        def supports_pkce? = false

        def parameters(state, redirect)
          { response_type: 'code' }.merge(super)
        end

        def token_params(code, _verifier, redirect)
          super(code, nil, redirect).slice(:grant_type, :code, :redirect_uri, :client_id, :client_secret)
        end
      end

      # Slack can report application-level errors on HTTP 200.
      class Slack < OpenID
        LABEL = 'Slack'
        URLS = { 'AUTHORIZE_URL' => 'https://slack.com/openid/connect/authorize',
                 'TOKEN_URL' => 'https://slack.com/api/openid.connect.token',
                 'USER_URL' => 'https://slack.com/api/openid.connect.userInfo' }.freeze
        CONFIG_ERRORS = %w[invalid_client invalid_client_id bad_client_secret].freeze

        def rejected_code?(value) = %w[invalid_grant invalid_code code_already_used].include?(value)

        def access_token(data)
          if data[:ok] == false && CONFIG_ERRORS.include?(data[:error])
            raise Error, "Slack OAuth configuration rejected: #{data[:error]}"
          end

          super
        end

        def profile(data, token)
          raise Error, 'Slack userInfo request was rejected' if data[:ok] == false

          super
        end

        private

        def handle(email, name, subject) = email || name || subject

        def display_name(data)
          parts = [data[:given_name], data[:family_name]].grep(String).reject { |part| part.strip.empty? }
          name = present(data[:name])
          name && !name.strip.empty? ? name : present(parts.join(' '))
        end

        def avatar(data)
          super || image(data, 512) || image(data, 192)
        end

        def image(data, size)
          present(data[:"https://slack.com/user_image_#{size}"])
        end
      end
    end
  end
end
