# frozen_string_literal: true

require 'jwt'
require 'openssl'

module Molecule
  module Utilities
    module WalletPass
      # Google Wallet RS256 JWT builder and signer.
      module GoogleJwt
        DEFAULT_AUDIENCE = 'google'
        DEFAULT_TYPE = 'savetowallet'
        DEFAULT_ORIGINS = ['https://wallet.google'].freeze
        DEFAULT_PASS_TYPE = 'eventTicket'

        PASS_TYPE_PAYLOAD_KEYS = {
          'eventTicket' => { class_key: 'eventTicketClasses', object_key: 'eventTicketObjects' }.freeze,
          'offer' => { class_key: 'offerClasses', object_key: 'offerObjects' }.freeze,
          'coupon' => { class_key: 'offerClasses', object_key: 'offerObjects' }.freeze,
          'loyalty' => { class_key: 'loyaltyClasses', object_key: 'loyaltyObjects' }.freeze,
          'giftCard' => { class_key: 'giftCardClasses', object_key: 'giftCardObjects' }.freeze,
          'flight' => { class_key: 'flightClasses', object_key: 'flightObjects' }.freeze,
          'transit' => { class_key: 'transitClasses', object_key: 'transitObjects' }.freeze,
          'generic' => { class_key: 'genericClasses', object_key: 'genericObjects' }.freeze
        }.freeze

        SIGN_ERROR = 'Failed to sign Google Wallet JWT — invalid service-account private key.'

        module_function

        def create_google_wallet_jwt(
          pass_class, pass_object, service_account,
          origins = DEFAULT_ORIGINS, pass_type = DEFAULT_PASS_TYPE
        )
          resolved_origins = origins.nil? ? DEFAULT_ORIGINS : origins
          resolved_type = (pass_type || DEFAULT_PASS_TYPE).to_s
          payload = build_payload(pass_class, pass_object, service_account, resolved_origins, resolved_type)
          key = load_rsa_key(service_account)
          JWT.encode(payload, key, 'RS256', { typ: 'JWT' })
        end

        def build_payload(pass_class, pass_object, service_account, origins, pass_type)
          keys = PASS_TYPE_PAYLOAD_KEYS.fetch(pass_type)
          {
            'iss' => service_account[:clientEmail] || service_account['clientEmail'],
            'aud' => DEFAULT_AUDIENCE,
            'typ' => DEFAULT_TYPE,
            'iat' => Time.now.to_i,
            'origins' => origins.dup,
            'payload' => { keys[:class_key] => [pass_class], keys[:object_key] => [pass_object] }
          }
        end

        def load_rsa_key(service_account)
          pem = service_account[:privateKey] || service_account['privateKey']
          raise StandardError, SIGN_ERROR unless pem.is_a?(String) && !pem.empty?

          key = OpenSSL::PKey.read(pem, '')
          raise StandardError, SIGN_ERROR unless key.is_a?(OpenSSL::PKey::RSA) && key.private?

          key
        rescue OpenSSL::PKey::PKeyError
          raise StandardError, SIGN_ERROR
        end
      end
    end
  end
end
