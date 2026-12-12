# frozen_string_literal: true

require 'json'
require_relative 'types'
require_relative 'utilities'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Fly network policies and raw-TCP egress probe verdict logic.
        module Egress
          DEFAULT_EGRESS_POLICY_NAME = 'molecule-sandbox-egress'
          DNS_PORT = 53
          EGRESS_PROBE_EXIT_REACHED = 9
          EGRESS_PROBE_EXIT_BLOCKED = 0
          DEFAULT_EGRESS_PROBE_TARGETS = '1.1.1.1:443,[2606:4700:4700::1111]:443'
          IPV4 = /\A\d{1,3}(\.\d{1,3}){3}\z/
          IPV6_BRACKETED = /\A\[[0-9a-fA-F:]+\]\z/

          # Defensive parser for Fly's undocumented network_policies LIST response shape.
          module PolicyParser
            module_function

            def extract_policy_id(response, name)
              entry = find_policy(response, name)
              id = entry && (entry[:id] || entry['id'])
              id.is_a?(String) && !id.empty? ? id : nil
            end

            def extract_policy_ports(response, name)
              entry = find_policy(response, name)
              rules = entry && (entry[:rules] || entry['rules'])
              return nil unless rules.is_a?(Array)

              collect_egress_rule_ports(rules)
            end

            def collect_egress_rule_ports(rules)
              ports = []
              rules.each do |rule|
                next unless rule.is_a?(Hash) && (rule[:direction] || rule['direction']) == 'egress'

                append_valid_ports(ports, rule[:ports] || rule['ports'])
              end
              ports
            end

            def append_valid_ports(ports, list)
              return unless list.is_a?(Array)

              list.each do |entry|
                parsed = valid_port_entry(entry)
                ports << parsed if parsed && !ports.include?(parsed)
              end
            end

            def valid_port_entry(entry)
              return nil unless entry.is_a?(Hash)

              proto = entry[:protocol] || entry['protocol']
              value = entry[:port] || entry['port']
              %w[tcp udp].include?(proto) && value.is_a?(Numeric) ? { protocol: proto, port: value } : nil
            end

            def find_policy(response, name)
              list = extract_policy_list(response)
              return nil unless list.is_a?(Array)

              list.find { |entry| entry.is_a?(Hash) && (entry[:name] || entry['name']) == name }
            end

            def extract_policy_list(response)
              return response if response.is_a?(Array)
              return nil unless response.is_a?(Hash)

              %i[policies network_policies data].map { |k| response[k] || response[k.to_s] }.find { |v| v.is_a?(Array) }
            end
          end

          # Verdict formatting and remediation messages for egress probe results.
          module VerdictBuilder
            module_function

            def format_ports(ports) = ports.map { |p| "#{p[:protocol]}/#{p[:port]}" }.join(', ')

            def describe_policy(policy_ports)
              return 'no Fly network policy applied by this provider' unless policy_ports

              "a Fly network policy allowing egress on #{format_ports(policy_ports)}"
            end

            def for_exit(exit_code, context)
              unexpected = Egress.unexpected_policy_ports(context[:appliedPolicyPorts], context[:policyPorts])
              return drift(context, unexpected) unless unexpected.empty?
              return open_state(context) if exit_code == EGRESS_PROBE_EXIT_REACHED
              return filtered(context) if exit_code == EGRESS_PROBE_EXIT_BLOCKED

              inconclusive(exit_code, context)
            end

            def drift(context, unexpected)
              policy = describe_policy(context[:policyPorts])
              reach = Egress.describe_public_reach(context[:appliedPolicyPorts])
              detail = "The Fly network policy in force on app \"#{context[:app]}\" allows " \
                       "#{format_ports(unexpected)}, which this provider never configured (it applies #{policy}). " \
                       "#{reach}"
              { state: 'open', detail: detail.strip, remediation: drift_remediation(context[:app]) }
            end

            def drift_remediation(app)
              'Something outside this provider widened the policy. Inspect it with ' \
                "`GET /v1/apps/#{app}/network_policies`, remove the rule that does not belong, " \
                'and restart the Machines — Fly applies a policy at boot, so an already-running Machine ' \
                'keeps the wider one until it is recreated.'
            end

            def open_state(context)
              targets = context[:targets].map { |t| Egress.format_egress_probe_target(t) }.join(', ')
              policy = describe_policy(context[:policyPorts])
              { state: 'open',
                detail: "A Machine in Fly app \"#{context[:app]}\" (#{policy}) opened a raw TCP connection to " \
                        "#{targets} — sandbox egress is NOT filtered.",
                remediation: open_remediation(context[:policyPorts]) }
            end

            def open_remediation(policy_ports)
              return policy_open_remediation if policy_ports

              'Set config.egressAllowedPorts (or FLY_SANDBOX_EGRESS_ALLOWED_PORTS, e.g. "tcp:3128,udp:53") so ' \
                'this provider applies a Fly network policy to every sandbox app. Fly drops everything else in ' \
                'that direction once one egress rule exists. See https://fly.io/docs/machines/guides-examples/network-policies/.'
            end

            def policy_open_remediation
              'The policy that is in force still permits the probe’s ports. A Fly network policy matches ' \
                'protocol and port ONLY — it has no host or CIDR matching — so it cannot be a host allowlist. ' \
                'Allow only the port of an egress proxy you control and route sandbox traffic through it. ' \
                'See https://fly.io/docs/machines/guides-examples/network-policies/.'
            end

            def filtered(context)
              targets = context[:targets].map { |t| Egress.format_egress_probe_target(t) }.join(', ')
              policy = describe_policy(context[:policyPorts])
              reach = Egress.describe_public_reach(context[:appliedPolicyPorts] || context[:policyPorts])
              suffix = reach.empty? ? '' : " #{reach}"
              { state: 'filtered',
                detail: "Raw TCP connects to #{targets} from a Machine in Fly app \"#{context[:app]}\" " \
                        "(#{policy}) were refused or timed out.#{suffix}" }
            end

            def inconclusive(exit_code, context)
              { state: 'inconclusive',
                detail: "The egress probe in Fly app \"#{context[:app]}\" exited #{exit_code}, which is neither " \
                        "#{EGRESS_PROBE_EXIT_BLOCKED} (every attempt blocked) nor #{EGRESS_PROBE_EXIT_REACHED} " \
                        '(a target was reached) — it did not complete its connection attempts, so nothing was ' \
                        'observed about egress.',
                remediation: 'Check that the probe image can run `node -e` (override it with ' \
                             'config.egressProbeImage), and that the Fly API token may create Machines ' \
                             'in the probe app.' }
            end
          end

          module_function

          def format_egress_probe_target(target)
            host = target[:host].to_s
            formatted = host.include?(':') ? "[#{host}]" : host
            "#{formatted}:#{target[:port]}"
          end

          def parse_egress_probe_targets(raw)
            entries = raw.is_a?(Array) ? raw : raw.to_s.split(',')
            entries.filter_map { |entry| parse_single_probe_target(entry.to_s.strip) }
          end

          def parse_single_probe_target(trimmed)
            index = trimmed.rindex(':')
            return nil unless index&.positive?

            host = trimmed[0...index]
            port = Support.parse_strict_port(trimmed[(index + 1)..])
            return nil unless port
            return { host:, port: } if IPV4.match?(host)
            return { host: host[1...-1], port: } if IPV6_BRACKETED.match?(host)

            nil
          end

          def parse_egress_allowed_ports(raw)
            entries = raw.to_s.split(',').map(&:strip).reject(&:empty?)
            return nil if entries.empty?

            entries.map { |entry| parse_allowed_port_entry(entry) }
          end

          def parse_allowed_port_entry(entry)
            left, right = entry.include?(':') ? entry.split(':', 2) : ['tcp', entry]
            protocol = left.downcase
            port = Support.parse_strict_port(right)
            unless %w[tcp udp].include?(protocol) && port
              raise "Invalid Fly egress port \"#{entry}\" — expected \"tcp:443\", \"udp:53\" or a bare port number."
            end

            { protocol:, port: }
          end

          def build_egress_probe_command(targets, timeout_ms)
            json = JSON.generate(targets.map { |t| { host: t[:host], port: t[:port] } })
            exit_expr = "open>0?#{EGRESS_PROBE_EXIT_REACHED}:#{EGRESS_PROBE_EXIT_BLOCKED}"
            script = "const net=require('net');const ts=#{json};" \
                     'if(!ts.length)process.exit(1);let open=0,left=ts.length;' \
                     "const done=()=>{if(--left===0)process.exit(#{exit_expr})};" \
                     'for(const t of ts){const s=net.connect({host:t.host,port:t.port});' \
                     "s.setTimeout(#{timeout_ms});s.on('connect',()=>{open++;s.destroy();done()});" \
                     "s.on('timeout',()=>{s.destroy();done()});s.on('error',()=>done())}"
            "node -e #{Utilities.shell_quote(script)}"
          end

          def describe_public_reach(policy_ports)
            reachable = Array(policy_ports).reject { |p| p[:protocol] == 'udp' && p[:port] == DNS_PORT }
            return '' if reachable.empty?

            ports = VerdictBuilder.format_ports(reachable)
            'Every allowed port is open to EVERY host, not only to the private service it exists for — ' \
              'a Fly network policy matches protocol and port with no destination field of any kind — so ' \
              "code in this app can still reach an arbitrary public host on #{ports}. " \
              'Route what must be filtered by host through an egress proxy on one of those ports.'
          end

          def unexpected_policy_ports(applied, intended)
            return [] unless applied

            wanted = Array(intended)
            applied.reject { |p| wanted.any? { |own| own[:protocol] == p[:protocol] && own[:port] == p[:port] } }
          end

          def verdict_for_probe_exit(exit_code, context) = VerdictBuilder.for_exit(exit_code, context)
          def extract_policy_id(response, name) = PolicyParser.extract_policy_id(response, name)
          def extract_policy_ports(response, name) = PolicyParser.extract_policy_ports(response, name)
        end
      end
    end
  end
end
