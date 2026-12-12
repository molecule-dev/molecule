# frozen_string_literal: true

require_relative 'wallet_pass/zip'
require_relative 'wallet_pass/apple_pass'
require_relative 'wallet_pass/google_jwt'
require_relative 'wallet_pass/handlers'

module Molecule
  module Utilities
    # Apple Wallet (.pkpass) and Google Wallet RS256 JWT pass generation.
    module WalletPass
      PKPASS_CONTENT_TYPE = Handlers::PKPASS_CONTENT_TYPE

      module_function

      def build_zip_buffer(entries)
        Zip.build_zip_buffer(entries)
      end

      def crc32(data)
        Zip.crc32(data)
      end

      def sha1_hex(data)
        Zip.sha1_hex(data)
      end

      def create_apple_pass(pass_data, certificates, assets = {})
        ApplePass.create_apple_pass(pass_data, certificates, assets)
      end

      def create_google_wallet_jwt(
        pass_class, pass_object, service_account,
        origins = GoogleJwt::DEFAULT_ORIGINS, pass_type = GoogleJwt::DEFAULT_PASS_TYPE
      )
        GoogleJwt.create_google_wallet_jwt(pass_class, pass_object, service_account, origins, pass_type)
      end

      def create_apple_pass_handler(options)
        Handlers.create_apple_pass_handler(options)
      end

      def create_google_wallet_pass_handler(options)
        Handlers.create_google_wallet_pass_handler(options)
      end
    end
  end
end
