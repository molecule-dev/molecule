# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'

module Molecule
  module Providers
    module Payments
      # DER ASN.1 extension reader enforcing Apple App Store certificate usage and OIDs.
      module AppleCertificateExtensions
        KEY_USAGE_OID = '551d0f'
        BASIC_CONSTRAINTS_OID = '551d13'
        APPLE_LEAF_PURPOSE = '2a864886f76364060b01'
        APPLE_ISSUER_PURPOSE = '2a864886f76364060201'

        module_function

        def fields(data)
          result = []
          offset = 0
          while offset < data.bytesize
            tag, size, offset = read_tlv_header(data, offset)
            raise 'Incomplete App Store certificate extension.' if offset + size > data.bytesize

            result << [tag, data.byteslice(offset, size)]
            offset += size
          end
          result
        end

        def read_tlv_header(data, offset)
          raise 'Incomplete App Store certificate extension.' if data.bytesize - offset < 2

          tag = data.getbyte(offset)
          size = data.getbyte(offset + 1)
          return [tag, size, offset + 2] if size < 0x80

          read_long_length(data, tag, size & 0x7f, offset + 2)
        end

        def read_long_length(data, tag, width, offset)
          if width < 1 || width > 4 || offset + width > data.bytesize
            raise 'Invalid App Store certificate extension length.'
          end

          size = data.byteslice(offset, width).bytes.reduce(0) { |acc, byte| (acc << 8) | byte }
          [tag, size, offset + width]
        end

        def require_signing_usage(certificate, authority:, purpose: nil)
          info = inspect_extensions(extract_extensions(certificate.to_der), purpose)
          mask = authority ? 0x04 : 0x80
          valid = info[:ca] == authority && info[:has_purpose] && info[:usage] &&
                  (info[:usage].getbyte(1) & mask).nonzero?
          raise 'The App Store signing certificate lacks the required trust purpose.' unless valid
        end

        def extract_extensions(der)
          signed = unwrap_sequence(unwrap_sequence(der))
          exts = signed ? fields(signed).find { |tag, _| tag == 0xa3 } : nil
          seq = exts ? unwrap_sequence(exts.last) : nil
          seq ? fields(seq) : []
        end

        def unwrap_sequence(bytes)
          return nil unless bytes

          first = fields(bytes).first
          first.last if first&.first == 0x30
        end

        def inspect_extensions(entries, purpose)
          state = { ca: false, usage: nil, has_purpose: purpose.nil? }
          entries.each { |tag, bytes| inspect_entry(bytes, purpose, state) if tag == 0x30 }
          state
        end

        def inspect_entry(bytes, purpose, state)
          oid, *rest = fields(bytes)
          value = rest.last
          return unless oid&.first == 0x06 && value&.first == 0x04

          apply_extension(oid.last.unpack1('H*'), value.last, purpose, state)
        end

        def apply_extension(id, payload, purpose, state)
          state[:has_purpose] = true if id == purpose
          state[:usage] = parse_key_usage(payload) if id == KEY_USAGE_OID
          state[:ca] = ca_flag?(payload) if id == BASIC_CONSTRAINTS_OID
        end

        def parse_key_usage(bytes)
          field = fields(bytes).first
          field.last if field&.first == 0x03 && field.last.bytesize > 1
        end

        def ca_flag?(bytes)
          seq = fields(bytes).first
          return false unless seq&.first == 0x30

          flag = fields(seq.last).first
          flag&.first == 0x01 && flag.last.bytesize == 1 && !flag.last.getbyte(0).zero?
        end
      end

      # Offline ES256 JWS compact verifier anchored to Apple Root CA - G3.
      module AppleJws
        APPLE_ROOT_CA_G3_BASE64 =
          'MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS' \
          'QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u' \
          'IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN' \
          'MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS' \
          'b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y' \
          'aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49' \
          'AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf' \
          'TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517' \
          'IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr' \
          'MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA' \
          'MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4' \
          'at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM' \
          '6BgD56KyKA=='
        APPLE_ROOT_CA_G3_DER = Base64.strict_decode64(APPLE_ROOT_CA_G3_BASE64).freeze

        module_function

        def decode_and_verify_jws(compact_jws, trusted_root_der = APPLE_ROOT_CA_G3_DER, now: Time.now)
          header_b64, payload_b64, sig_b64 = split_compact(compact_jws)
          header = parse_header(header_b64)
          chain = parse_chain(header[:x5c])
          leaf = verify_chain(chain, OpenSSL::X509::Certificate.new(trusted_root_der), now)
          verify_signature(leaf, "#{header_b64}.#{payload_b64}", Base64.urlsafe_decode64(sig_b64))
          JSON.parse(Base64.urlsafe_decode64(payload_b64), symbolize_names: true)
        end

        def split_compact(compact_jws)
          parts = compact_jws.to_s.split('.', -1)
          return parts if parts.length == 3

          raise "Malformed JWS: expected 3 dot-separated parts, got #{parts.length}."
        end

        def parse_header(header_b64)
          header = JSON.parse(Base64.urlsafe_decode64(header_b64), symbolize_names: true)
          raise %(Unsupported JWS alg "#{header[:alg]}" — only ES256 is trusted.) unless header[:alg] == 'ES256'

          unless header[:x5c].is_a?(Array) && [2, 3].include?(header[:x5c].length)
            raise 'JWS header is missing an x5c certificate chain.'
          end

          header
        end

        def parse_chain(x5c)
          x5c.each_with_index.map do |cert_b64, index|
            raise 'Invalid certificate representation.' unless cert_b64.is_a?(String) && cert_b64.length <= 16_384

            OpenSSL::X509::Certificate.new(Base64.decode64(cert_b64))
          rescue StandardError
            raise "JWS x5c[#{index}] is not a valid X.509 certificate."
          end
        end

        def verify_chain(chain, trusted_root, now)
          leaf, intermediate, supplied_root = chain
          raise 'Missing App Store signing chain.' unless leaf && intermediate

          verify_validity([leaf, intermediate, trusted_root], now)
          verify_issuance(leaf, intermediate, supplied_root, trusted_root)
          verify_usage_and_curve(leaf, intermediate, trusted_root)
          leaf
        end

        def verify_validity(certs, now)
          certs.each_with_index do |cert, index|
            next unless now < cert.not_before || now > cert.not_after

            raise "JWS x5c[#{index}] (#{cert.subject}) is expired or not yet valid."
          end
        end

        def verify_issuance(leaf, intermediate, supplied_root, trusted_root)
          unless leaf.issuer == intermediate.subject && leaf.verify(intermediate.public_key)
            raise 'JWS certificate chain is broken between x5c[0] and x5c[1].'
          end
          return if root_matches?(intermediate, supplied_root, trusted_root)

          raise 'JWS certificate chain does not terminate at the trusted root CA — refusing to trust the payload.'
        end

        def root_matches?(intermediate, supplied_root, trusted_root)
          return false if supplied_root && supplied_root.to_der != trusted_root.to_der

          intermediate.issuer == trusted_root.subject && intermediate.verify(trusted_root.public_key)
        end

        def verify_usage_and_curve(leaf, intermediate, trusted_root)
          ext = AppleCertificateExtensions
          ext.require_signing_usage(leaf, authority: false, purpose: ext::APPLE_LEAF_PURPOSE)
          ext.require_signing_usage(intermediate, authority: true, purpose: ext::APPLE_ISSUER_PURPOSE)
          ext.require_signing_usage(trusted_root, authority: true)
          key = leaf.public_key
          return if key.is_a?(OpenSSL::PKey::EC) && key.group.curve_name == 'prime256v1'

          raise 'The App Store signing certificate must use the P-256 curve.'
        end

        def verify_signature(leaf, signing_input, raw_sig)
          der = raw_sig.bytesize == 64 ? p1363_to_der(raw_sig) : nil
          return if der && leaf.public_key.verify('SHA256', der, signing_input)

          raise 'JWS signature does not verify against the leaf certificate public key.'
        end

        def p1363_to_der(raw_sig)
          first = OpenSSL::ASN1::Integer.new(OpenSSL::BN.new(raw_sig.byteslice(0, 32), 2))
          second = OpenSSL::ASN1::Integer.new(OpenSSL::BN.new(raw_sig.byteslice(32, 32), 2))
          OpenSSL::ASN1::Sequence.new([first, second]).to_der
        end
      end
    end
  end
end
