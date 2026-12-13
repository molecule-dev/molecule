# frozen_string_literal: true

require 'base64'
require_relative '../../analytics'
require_relative '../../secrets'
require_relative '../http'

module Molecule
  module Providers
    # Shared email configuration, attachment decoding and delivery diagnostics.
    module EmailEnvelope
      private

      def list(field) = field.is_a?(Array) ? field : [field]
      def address(item) = item.is_a?(String) ? item : item.fetch(:address)
      def accepted(field) = list(field).map { |item| address(item) }
      def present(value) = (value unless value.to_s.empty?)

      def required(key)
        value = ENV.fetch(key, nil)
        return value unless value.to_s.empty?

        Secrets.register_package("@molecule/api-emails-#{self.class::NAME.downcase}")
        raise Secrets.config_not_configured_error(key, 'email sending')
      end

      def encoded(attachment)
        content = attachment[:content]
        raise "Stream attachments are not supported by the #{self.class::NAME} provider" unless content.is_a?(String)

        encoding = attachment.fetch(:encoding, 'utf8').downcase
        Base64.strict_encode64(content.encoding == Encoding::BINARY ? content : decode(content, encoding))
      end

      def decode(content, encoding)
        case encoding
        when 'base64', 'base64url' then Base64.decode64(content.tr('-_', '+/'))
        when 'hex' then [content].pack('H*')
        when 'utf16le', 'utf-16le', 'ucs2', 'ucs-2' then content.encode(Encoding::UTF_16LE)
        when 'binary', 'latin1', 'ascii' then content.codepoints.pack('C*')
        when 'utf-8', 'utf8' then content
        else
          raise ArgumentError, "Unknown encoding: #{encoding}" if self.class::NAME == 'SendGrid'

          content
        end
      end

      def failure(operation, name)
        Molecule::Analytics.track_bond_failure(bond: "emails-#{self.class::NAME.downcase}",
                                               operation:, error: { name: })
      end

      def one_line(value, label)
        raise TypeError, "Email #{label} must fit on one line" if value.to_s.match?(/[\r\n]/)

        value
      end
    end
  end
end
