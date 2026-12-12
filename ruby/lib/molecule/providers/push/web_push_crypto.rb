# frozen_string_literal: true

require 'base64'
require 'json'
require 'openssl'
require 'securerandom'
require 'uri'

module Molecule
  module Providers
    module Push
      # EC P-256 key generation, VAPID ES256 JWT signing, and RFC 8291 aes128gcm encryption.
      module WebPushCrypto
        EC_SPKI_PREFIX = ['3059301306072a8648ce3d020106082a8648ce3d030107034200'].pack('H*').freeze
        EC_PRIV_PREFIX = ['30770201010420'].pack('H*').freeze
        EC_PRIV_MIDDLE = ['a00a06082a8648ce3d030107a144034200'].pack('H*').freeze
        VAPID_EXP_SECONDS = 12 * 3600
        RECORD_SIZE = 4096

        module_function

        def generate_vapid_keys
          key = OpenSSL::PKey::EC.generate('prime256v1')
          pub = key.public_key.to_octet_string(:uncompressed)
          priv = key.private_key.to_s(2).rjust(32, "\x00".b)
          { publicKey: b64url(pub), privateKey: b64url(priv) }
        end

        def load_public_key(raw_bytes)
          valid = raw_bytes.bytesize == 65 && raw_bytes.getbyte(0) == 0x04
          raise ArgumentError, 'Invalid P-256 public key' unless valid

          OpenSSL::PKey.read([EC_SPKI_PREFIX, raw_bytes].join)
        end

        def load_private_key(priv_bytes, pub_bytes)
          padded = priv_bytes.rjust(32, "\x00".b)
          raise ArgumentError, 'Invalid P-256 private key' unless padded.bytesize == 32 && pub_bytes.bytesize == 65

          OpenSSL::PKey.read([EC_PRIV_PREFIX, padded, EC_PRIV_MIDDLE, pub_bytes].join)
        end

        def vapid_authorization(endpoint, vapid, now: Time.now.to_i)
          aud = audience_for(endpoint)
          token = sign_vapid_jwt(aud, vapid, now)
          "vapid t=#{token}, k=#{vapid[:publicKey]}"
        end

        def audience_for(endpoint)
          uri = URI.parse(endpoint)
          default_port = uri.scheme == 'https' ? 443 : 80
          port_part = uri.port && uri.port != default_port ? ":#{uri.port}" : ''
          "#{uri.scheme}://#{uri.host}#{port_part}"
        end

        def sign_vapid_jwt(aud, vapid, now)
          header = b64url(JSON.generate(typ: 'JWT', alg: 'ES256'))
          payload = b64url(JSON.generate(aud:, exp: now + VAPID_EXP_SECONDS, sub: vapid[:subject]))
          unsigned = "#{header}.#{payload}"
          key = load_private_key(b64url_decode(vapid[:privateKey]), b64url_decode(vapid[:publicKey]))
          der_sig = key.sign(OpenSSL::Digest.new('SHA256'), unsigned)
          "#{unsigned}.#{b64url(der_to_p1363(der_sig))}"
        end

        def der_to_p1363(der_sig)
          seq = OpenSSL::ASN1.decode(der_sig).value
          [pad32(seq.first.value), pad32(seq.last.value)].join
        end

        def pad32(num) = num.to_s(2).rjust(32, "\x00".b).byteslice(-32, 32)

        def encrypt_aes128gcm(p256dh, auth, plaintext, salt: SecureRandom.random_bytes(16),
                              as_key: OpenSSL::PKey::EC.generate('prime256v1'))
          ua_pub = b64url_decode(p256dh)
          as_pub = as_key.public_key.to_octet_string(:uncompressed)
          cek, nonce = derive_cek_and_nonce(as_key.derive(load_public_key(ua_pub)), b64url_decode(auth),
                                            [ua_pub, as_pub].join, salt)
          pack_aes128gcm(salt, as_pub, aes_gcm_encrypt(cek, nonce, "#{plaintext.to_s.b}\x02".b))
        end

        def pack_aes128gcm(salt, as_pub, ciphertext)
          [salt, [RECORD_SIZE].pack('N'), "\x41".b, as_pub, ciphertext].join
        end

        def decrypt_aes128gcm(ua_priv_key, auth, body)
          salt = body.byteslice(0, 16)
          idlen = body.getbyte(20)
          as_pub = body.byteslice(21, idlen)
          ua_pub = ua_priv_key.public_key.to_octet_string(:uncompressed)
          cek, nonce = derive_cek_and_nonce(ua_priv_key.derive(load_public_key(as_pub)), b64url_decode(auth),
                                            [ua_pub, as_pub].join, salt)
          aes_gcm_decrypt(cek, nonce, body.byteslice((21 + idlen)..)).sub(/\x02\x00*\z/n, '').force_encoding('UTF-8')
        end

        def derive_cek_and_nonce(ecdh_secret, auth_secret, pub_pair, salt)
          prk_key = hmac_sha256(auth_secret, ecdh_secret)
          ikm = hmac_sha256(prk_key, ["WebPush: info\x00".b, pub_pair, "\x01".b].join)
          prk = hmac_sha256(salt, ikm)
          cek = hmac_sha256(prk, "Content-Encoding: aes128gcm\x00\x01".b).byteslice(0, 16)
          nonce = hmac_sha256(prk, "Content-Encoding: nonce\x00\x01".b).byteslice(0, 12)
          [cek, nonce]
        end

        def aes_gcm_encrypt(cek, nonce, plaintext)
          cipher = OpenSSL::Cipher.new('aes-128-gcm').encrypt
          cipher.key = cek
          cipher.iv = nonce
          cipher.auth_data = ''.b
          [cipher.update(plaintext), cipher.final, cipher.auth_tag(16)].join
        end

        def aes_gcm_decrypt(cek, nonce, data)
          cipher = OpenSSL::Cipher.new('aes-128-gcm').decrypt
          cipher.key = cek
          cipher.iv = nonce
          cipher.auth_tag = data.byteslice(-16, 16)
          cipher.auth_data = ''.b
          [cipher.update(data.byteslice(0, data.bytesize - 16)), cipher.final].join
        end

        def hmac_sha256(key, data) = OpenSSL::HMAC.digest('SHA256', key, data)
        def b64url(bytes) = Base64.urlsafe_encode64(bytes, padding: false)

        def b64url_decode(str)
          pad = (4 - (str.length % 4)) % 4
          Base64.urlsafe_decode64("#{str}#{'=' * pad}")
        end
      end
    end
  end
end
