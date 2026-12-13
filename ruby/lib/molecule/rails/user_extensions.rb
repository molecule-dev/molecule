# frozen_string_literal: true

require 'base64'
require_relative '../providers/http'

module Molecule
  # Profile update validation and OAuth/provisioning helpers for @molecule/api-resource-user.
  module UserUpdateHelpers
    MAX_AVATAR_BYTES = 1_500_000
    MAX_BIO_CHARS = 500
    USERNAME_RE = /\A[A-Za-z0-9][A-Za-z0-9_.-]*\z/
    EMAIL_RE = /\A[^\s@]+@[^\s@]+\.[^\s@]+\z/

    module_function

    def extract_patch(body, user, passwords)
      attrs = {}
      err = apply_identity_fields(body, user, passwords, attrs) || apply_profile_fields(body, attrs)
      return [nil, err] if err
      return [nil, ['noUpdatableFields', 400]] if attrs.empty?

      [attrs, nil]
    end

    def apply_identity_fields(body, user, passwords, attrs)
      apply_username(body, attrs) || apply_email(body, user, passwords, attrs)
    end

    def apply_username(body, attrs)
      return nil unless body.key?('username')

      val = body['username'].to_s.strip
      return ['usernameCannotBeEmpty', 400] if val.empty?
      return ['usernameInvalid', 400] unless USERNAME_RE.match?(val)

      attrs[:username] = val[0, 255]
      nil
    end

    def apply_email(body, user, passwords, attrs)
      return nil unless body.key?('email')

      val = body['email'].to_s.strip.downcase
      return ['emailInvalid', 400] unless EMAIL_RE.match?(val)

      if val != user.email && user.password_digest.present?
        err = verify_email_password(body['currentPassword'], user, passwords)
        return err if err
      end
      attrs[:email] = val
      attrs[:email_verified] = false if val != user.email
      nil
    end

    def verify_email_password(current, user, passwords)
      return ['currentPasswordRequired', 400] if current.to_s.empty?
      return ['currentPasswordIncorrect', 403] unless passwords.matches?(user.password_digest, current.to_s)

      nil
    end

    def apply_profile_fields(body, attrs)
      attrs[:name] = body['name'].to_s[0, 255] if body.key?('name')
      apply_avatar_bio(body, attrs) || apply_oauth_data(body, attrs)
    end

    def apply_avatar_bio(body, attrs)
      if body.key?('avatar')
        return ['avatarTooLarge', 400] if body['avatar'].to_s.bytesize > MAX_AVATAR_BYTES

        attrs[:avatar] = body['avatar']
      end
      if body.key?('bio')
        return ['bioTooLong', 400] if body['bio'].to_s.length > MAX_BIO_CHARS

        attrs[:bio] = body['bio']
      end
      nil
    end

    def apply_oauth_data(body, attrs)
      return nil unless body.key?('oauthData')
      return ['oauthDataInvalid', 400] unless body['oauthData'].nil? || body['oauthData'].is_a?(Hash)

      attrs[:oauth_data] = body['oauthData']
      nil
    end

    def sanitize_redirect_path(value)
      raw = value.to_s.strip
      return '/' if raw.empty? || !raw.start_with?('/') || raw.start_with?('//') || raw.include?('\\')

      raw
    end

    def fetch_avatar_data_uri(url)
      return nil unless url.is_a?(String) && %r{\Ahttps?://}i.match?(url)

      res = HTTP.get(url, responseType: 'arraybuffer', timeout: 5_000)
      encode_avatar_response(res)
    rescue StandardError
      nil
    end

    def encode_avatar_response(res)
      data = res[:data].to_s.b
      return nil if data.empty? || data.bytesize > MAX_AVATAR_BYTES

      hdrs = (res[:headers] || {}).transform_keys(&:downcase)
      ctype = hdrs['content-type'].to_s.split(';').first || 'image/png'
      "data:#{ctype};base64,#{Base64.strict_encode64(data)}"
    end
  end
end
