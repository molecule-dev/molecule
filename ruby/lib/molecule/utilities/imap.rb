# frozen_string_literal: true

require_relative 'imap/body_structure'
require_relative 'imap/client'
require_relative 'imap/headers'
require_relative 'imap/net_imap_driver'
require_relative 'imap/normalize'

module Molecule
  module Utilities
    # IMAP client wrapper and MIME/envelope normalization helpers matching @molecule/api-imap.
    module Imap
      module_function

      def parse_headers(raw) = Headers.parse_headers(raw)
      def flatten_body_structure(root) = BodyStructure.flatten_body_structure(root)
      def classify_text_part(part) = BodyStructure.classify_text_part(part)
      def attachment_part?(part) = BodyStructure.attachment_part?(part)
      def normalize_addresses(raw) = Normalize.normalize_addresses(raw)
      def normalize_date(raw) = Normalize.normalize_date(raw)
      def normalize_flags(raw) = Normalize.normalize_flags(raw)
      def normalize_folder(raw) = Normalize.normalize_folder(raw)
      def normalize_subject(raw) = Normalize.normalize_subject(raw)
      def attachments?(root) = Normalize.attachments?(root)
      def normalize_envelope(envelope) = Normalize.normalize_envelope(envelope)

      def connect_imap(config, factory: nil)
        builder = factory || ->(opts) { NetImapDriver.new(opts) }
        driver = builder.call(driver_options(config))
        connect_driver(driver)
        Client.new(driver)
      end

      def driver_options(config)
        auth = config[:auth]
        driver_auth = auth.key?(:accessToken) ? auth.slice(:user, :accessToken) : auth.slice(:user, :pass)
        { host: config[:host], port: config[:port], secure: config[:secure],
          auth: driver_auth, tls: config[:tls], logger: false }
      end

      def connect_driver(driver)
        driver.connect
      rescue StandardError => e
        code = auth_error?(e) ? 'auth-failed' : 'connection-failed'
        raise ImapError.new(code, "IMAP #{code}: #{e.message}")
      end

      def auth_error?(error)
        (error.respond_to?(:authentication_failed) && error.authentication_failed == true) ||
          (error.respond_to?(:code) && error.code == 'AUTHENTICATIONFAILED') ||
          (defined?(Net::IMAP::NoResponseError) && error.is_a?(Net::IMAP::NoResponseError))
      end
    end
  end
end
