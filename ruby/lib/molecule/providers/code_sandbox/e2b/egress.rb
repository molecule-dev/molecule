# frozen_string_literal: true

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        ALL_TRAFFIC = '0.0.0.0/0'
        EGRESS_PROBE_ALLOW = 'registry.npmjs.org'
        EGRESS_PROBE_DENY = 'example.com'

        NON_PUBLIC_IPV4_CIDRS = %w[
          10.0.0.0/8
          100.64.0.0/10
          127.0.0.0/8
          169.254.0.0/16
          172.16.0.0/12
          192.0.0.0/24
          192.0.2.0/24
          192.168.0.0/16
          198.18.0.0/15
          198.51.100.0/24
          203.0.113.0/24
          224.0.0.0/4
          240.0.0.0/4
        ].freeze

        # Verdict constructors for observational egress probing.
        module EgressVerdicts
          module_function

          def open(allowed, denied_host, denied_ip)
            {
              state: 'open',
              detail: "Non-allow-listed egress was reachable (host=#{denied_host}, rawIP=#{denied_ip}, " \
                      "allowed=#{allowed}).",
              remediation: 'Ensure updateNetwork applies allowOut + denyOut:[0.0.0.0/0]; ' \
                           'check the E2B account supports network policy.'
            }
          end

          def no_network(allowed, denied_host, denied_ip)
            {
              state: 'inconclusive',
              detail: "probe sandbox had no network (allowed=#{allowed}; host=#{denied_host}, rawIP=#{denied_ip}).",
              remediation: 'The allow-listed control host did not answer, so the probe observed nothing. ' \
                           'Check the sandbox template / E2B networking.'
            }
          end

          def filtered(allowed, denied_host, denied_ip)
            {
              state: 'filtered',
              detail: "deny-by-default verified: #{EGRESS_PROBE_ALLOW}=#{allowed} reachable; " \
                      "#{EGRESS_PROBE_DENY}=#{denied_host} and raw IP=#{denied_ip} blocked."
            }
          end

          def unreadable(allowed, denied_host, denied_ip)
            {
              state: 'inconclusive',
              detail: "Egress probe output was unreadable (host=#{denied_host}, rawIP=#{denied_ip}, " \
                      "allowed=#{allowed})."
            }
          end

          def policy_failed(policy_error)
            {
              state: 'inconclusive',
              detail: 'Egress probe ran, but its deny-by-default policy could not be applied, so the ' \
                      "observation cannot be attributed to one: #{policy_error.message}",
              remediation: 'Check the E2B account/SDK supports network policy (updateNetwork), then re-probe.'
            }
          end
        end

        # Egress policy payload builders and observational probe verdict classification.
        module Egress
          ANSWERED_RE = /\A[1-5]\d\d\z/
          BLOCKED_RE = /\A0*\z/
          CURL_STATUS_FMT = ['%', '{http_code}'].join

          module_function

          def deny_by_default(allow_out) = { allowOut: allow_out, denyOut: [ALL_TRAFFIC] }
          def public_internet_only = { denyOut: NON_PUBLIC_IPV4_CIDRS.dup }

          def classify_egress_probe(codes)
            allowed, denied_host, denied_ip = extract_codes(codes)
            if answered?(denied_host) || answered?(denied_ip)
              return EgressVerdicts.open(allowed, denied_host, denied_ip)
            end
            return EgressVerdicts.no_network(allowed, denied_host, denied_ip) unless answered?(allowed)
            if blocked?(denied_host) && blocked?(denied_ip)
              return EgressVerdicts.filtered(allowed, denied_host, denied_ip)
            end

            EgressVerdicts.unreadable(allowed, denied_host, denied_ip)
          end

          def answered?(code) = ANSWERED_RE.match?(code)
          def blocked?(code) = BLOCKED_RE.match?(code)

          def extract_codes(codes)
            [
              Dispatch.pick_opt(codes, :allowed, default: '').to_s,
              Dispatch.pick_opt(codes, :deniedHost, :denied_host, default: '').to_s,
              Dispatch.pick_opt(codes, :deniedIp, :denied_ip, default: '').to_s
            ]
          end

          def probe_sandbox(handle)
            policy_error = apply_probe_policy(handle)
            verdict = classify_egress_probe(run_probe_curls(handle))
            policy_error && verdict[:state] != 'open' ? EgressVerdicts.policy_failed(policy_error) : verdict
          rescue StandardError => e
            { state: 'inconclusive', detail: "Egress probe could not run: #{e.message}" }
          end

          def apply_probe_policy(handle)
            base_domain = EGRESS_PROBE_ALLOW.split('.').last(2).join('.')
            handle.apply_network([EGRESS_PROBE_ALLOW, "*.#{base_domain}"])
            nil
          rescue StandardError => e
            e
          end

          def run_probe_curls(handle)
            codes = [EGRESS_PROBE_ALLOW, EGRESS_PROBE_DENY, '1.1.1.1'].map { |host| curl_code(handle, host) }
            { allowed: codes[0], deniedHost: codes[1], deniedIp: codes[2] }
          end

          def curl_code(handle, host)
            res = handle.exec("curl -s -o /dev/null -m 8 -w '#{CURL_STATUS_FMT}' https://#{host}/")
            res[:stdout].to_s.strip
          end

          def destroy_probe(provider, id)
            last_error = nil
            2.times do
              provider.destroy(id)
              return nil
            rescue StandardError => e
              last_error = e
            end
            "(The probe sandbox #{id} could not be destroyed and is left behind: #{last_error.message}.)"
          end
        end
      end
    end
  end
end
