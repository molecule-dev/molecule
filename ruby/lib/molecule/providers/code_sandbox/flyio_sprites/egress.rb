# frozen_string_literal: true

require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        EGRESS_PROBE_TIMEOUT_SECONDS = 8
        EGRESS_POLICY_PROPAGATION_MS = 30_000
        EGRESS_POLICY_POLL_MS = 3_000

        # Verdict constructors for Sprites egress observation.
        module EgressVerdicts
          CANARY_HOST = 'example.com'

          module_function

          def no_rules_open
            {
              state: 'open',
              detail: "No defaultNetworkRules are configured and a fresh sprite reached https://#{CANARY_HOST} " \
                      '— sprite egress is unrestricted.',
              remediation: 'Set SpritesConfig.defaultNetworkRules to an allow-list of the domains sandboxes need.'
            }
          end

          def no_rules_inconclusive
            {
              state: 'inconclusive',
              detail: "The canary probe to https://#{CANARY_HOST} failed with no policy configured — " \
                      'that is indistinguishable from the canary being unreachable.'
            }
          end

          def filtered(domain)
            {
              state: 'filtered',
              detail: "Sprite network policy enforced: #{domain} connected and the " \
                      "non-allowlisted canary #{CANARY_HOST} was denied."
            }
          end

          def open_with_policy
            {
              state: 'open',
              detail: "The non-allowlisted canary #{CANARY_HOST} was reachable despite the configured policy.",
              remediation: 'Check the sprite network policy rules and their propagation.'
            }
          end

          def both_failed(domain)
            {
              state: 'inconclusive',
              detail: "Both the allowed target #{domain} and the canary failed — the probe " \
                      'cannot distinguish filtering from the sprite having no egress at all.'
            }
          end

          def probe_failed(error)
            {
              state: 'inconclusive',
              detail: "The Sprites egress probe could not run: #{error.message}",
              remediation: 'Check that SPRITE_TOKEN can create sprites and that the organization has capacity.'
            }
          end
        end

        # Two-sided observational egress verification with policy-propagation polling.
        module Egress
          CANARY_HOST = EgressVerdicts::CANARY_HOST

          module_function

          def verify(ctx)
            probe_name = "#{ctx[:prefix]}egress-probe-#{(ctx[:clock].call * 1000).to_i.to_s(36)}"
            rules = ctx[:default_network_rules]
            allow_rule = find_allow_rule(rules)
            sprite = nil
            run_probe_flow(ctx, probe_name, rules, allow_rule) { |created| sprite = created }
          rescue StandardError => e
            EgressVerdicts.probe_failed(e)
          ensure
            reap_probe(ctx, probe_name) if sprite
          end

          def find_allow_rule(rules)
            Array(rules).find do |rule|
              Dispatch.read_attr(rule, :action).to_s == 'allow' && !Dispatch.read_attr(rule, :domain).to_s.empty?
            end
          end

          def run_probe_flow(ctx, probe_name, rules, allow_rule)
            sprite = create_probe_sprite(ctx[:client], probe_name, rules)
            yield sprite
            canary_reachable = poll_canary(sprite, allow_rule, ctx)
            return no_rules_verdict(canary_reachable) unless allow_rule

            evaluate_with_rules(sprite, allow_rule, canary_reachable)
          end

          def create_probe_sprite(client, probe_name, rules)
            sprite = Dispatch.invoke(client, %i[create_sprite createSprite], probe_name,
                                     { urlSettings: { auth: 'sprite' }, waitForCapacity: true })
            apply_probe_rules(sprite, rules)
            sprite
          end

          def apply_probe_rules(sprite, rules)
            return unless rules && !rules.empty?

            Dispatch.invoke(sprite, %i[update_network_policy updateNetworkPolicy], { rules: })
          end

          def probe_host?(sprite, host)
            cmd = "curl -sI --max-time #{EGRESS_PROBE_TIMEOUT_SECONDS} https://#{host} " \
                  '> /dev/null && echo OK || echo BLOCKED'
            result = Dispatch.invoke(sprite, %i[exec_file execFile], 'sh', ['-c', cmd],
                                     { timeout: (EGRESS_PROBE_TIMEOUT_SECONDS + 5) * 1000 })
            Dispatch.read_attr(result, :stdout).to_s.include?('OK')
          end

          def poll_canary(sprite, allow_rule, ctx)
            reachable = probe_host?(sprite, CANARY_HOST)
            propagation_ms = ctx[:egress_propagation_ms]
            return reachable unless allow_rule && reachable && propagation_ms.positive?

            poll_until_denied(sprite, ctx, propagation_ms)
          end

          def poll_until_denied(sprite, ctx, propagation_ms)
            deadline = ctx[:clock].call + (propagation_ms / 1000.0)
            poll_s = ctx[:egress_poll_ms] / 1000.0
            reachable = true
            while reachable && ctx[:clock].call < deadline
              ctx[:sleeper].call(poll_s)
              reachable = probe_host?(sprite, CANARY_HOST)
            end
            reachable
          end

          def no_rules_verdict(canary_reachable)
            canary_reachable ? EgressVerdicts.no_rules_open : EgressVerdicts.no_rules_inconclusive
          end

          def evaluate_with_rules(sprite, allow_rule, canary_reachable)
            domain = Dispatch.read_attr(allow_rule, :domain).to_s
            allowed_reachable = probe_host?(sprite, domain)
            return EgressVerdicts.filtered(domain) if allowed_reachable && !canary_reachable
            return EgressVerdicts.open_with_policy if canary_reachable

            EgressVerdicts.both_failed(domain)
          end

          def reap_probe(ctx, probe_name)
            Dispatch.invoke(ctx[:client], %i[delete_sprite deleteSprite], probe_name)
          rescue StandardError => e
            ctx[:logger].warn("Failed to delete egress probe sprite #{probe_name}: #{e.message}")
          end
        end
      end
    end
  end
end
