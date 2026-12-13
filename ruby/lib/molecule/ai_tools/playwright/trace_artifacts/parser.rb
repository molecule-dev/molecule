# frozen_string_literal: true

require 'json'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Parses action timelines, secondary browser contexts, and numeric fields in TRACE records.
          module ActionParser
            module_function

            def parse_last_action(value)
              return nil unless value.is_a?(Hash) && value['api'].is_a?(String)

              start_ms = coerce_number(value['start'])
              return nil if start_ms.nil?

              out = build_last_action_base(value, start_ms)
              copy_page_urls(out, value)
              out
            end

            def build_last_action_base(value, start_ms)
              {
                api: value['api'], start: start_ms, end: coerce_number(value['end']),
                requests: Array(value['requests']).filter_map { |req| Parser.parse_trace_request(req) }
              }
            end

            def copy_page_urls(out, value)
              out[:pageBefore] = value['pageBefore'] if value['pageBefore'].is_a?(String)
              out[:pageAfter] = value['pageAfter'] if value['pageAfter'].is_a?(String)
            end

            def parse_actions(raw)
              return [] unless raw.is_a?(Array)

              raw.filter_map { |entry| parse_single_action(entry) }
            end

            def parse_single_action(entry)
              return nil unless entry.is_a?(Hash) && entry['api'].is_a?(String)

              start_ms = coerce_number(entry['start'])
              return nil if start_ms.nil?

              action = { api: entry['api'], start: start_ms, end: coerce_number(entry['end']) }
              copy_action_fields(action, entry)
              action
            end

            def copy_action_fields(action, entry)
              %w[context pageId frameId value].each do |key|
                action[key.to_sym] = entry[key] if entry[key].is_a?(String)
              end
              sel = entry['selector']
              action[:selector] = sel if sel.is_a?(String) && !sel.empty?
            end

            def parse_other_contexts(raw)
              return [] unless raw.is_a?(Array)

              raw.filter_map do |entry|
                next unless entry.is_a?(Hash) && entry['context'].is_a?(String)

                reqs = Array(entry['requests']).filter_map { |req| Parser.parse_trace_request(req) }
                { context: entry['context'], requests: reqs }
              end
            end

            def coerce_number(value)
              return value if value.is_a?(Numeric) && value.finite?

              parse_float_string(value)
            end

            def parse_float_string(value)
              return nil unless value.is_a?(String) && !value.strip.empty?

              parsed = Float(value, exception: false)
              return nil if parsed.nil? || !parsed.finite?

              parsed == parsed.to_i ? parsed.to_i : parsed
            end
          end

          # Structured sub-parsers for timeoutTiming, missingText, readContradiction, and hiddenBox.
          module DetailParsers
            IMAGE_KEYS = %w[src width height style className alt].freeze

            module_function

            def parse_timeout_timing(value)
              return nil unless valid_timeout_envelope?(value)

              budget = value['budgetMs']
              slowest = value['slowest']
              return nil unless slowest.all? { |req| valid_slowest_entry?(req, budget) }
              return nil unless slowest.any? { |req| req['waitMs'] >= 1000 }

              { budgetMs: budget, responseWaitMs: value['responseWaitMs'],
                slowest: slowest.map { |req| symbolize_slowest(req) } }
            end

            def valid_timeout_envelope?(value)
              return false unless value.is_a?(Hash)

              budget = value['budgetMs']
              wait = value['responseWaitMs']
              slowest = value['slowest']
              finite_positive?(budget) && finite_num?(wait) && wait >= budget * 0.5 && wait <= budget &&
                slowest.is_a?(Array) && slowest.length.between?(1, 3)
            end

            def valid_slowest_entry?(req, budget)
              valid_slowest_header?(req) && valid_slowest_timings?(req, budget)
            end

            def valid_slowest_header?(req)
              req.is_a?(Hash) && req['method'].is_a?(String) && req['path'].is_a?(String) &&
                req['status'].is_a?(Numeric) && req['status'] >= 200 && req['status'] < 400
            end

            def valid_slowest_timings?(req, budget)
              wait = req['waitMs']
              total = req['totalMs']
              finite_nonneg?(wait) && finite_num?(total) && total >= wait && total <= budget + 1
            end

            def symbolize_slowest(req)
              { method: req['method'], path: req['path'], status: req['status'],
                waitMs: req['waitMs'], totalMs: req['totalMs'] }
            end

            def parse_missing_text(value)
              return nil unless value.is_a?(Hash)
              return nil unless %w[text method path].all? { |key| nonempty_str?(value[key]) }

              out = { text: value['text'], method: value['method'], path: value['path'] }
              out[:dropped] = true if value['dropped'] == true
              out
            end

            def parse_read_contradiction(value)
              return nil unless valid_contradiction_header?(value)

              write = Parser.parse_trace_request(value['write'])
              read = Parser.parse_trace_request(value['read'])
              return nil if write.nil? || read.nil?

              { field: value['field'], writeValue: value['writeValue'], readValue: value['readValue'],
                write: write, read: read }
            end

            def valid_contradiction_header?(value)
              value.is_a?(Hash) && nonempty_str?(value['field']) &&
                bool?(value['writeValue']) && bool?(value['readValue'])
            end

            def parse_hidden_box(value)
              return nil unless value.is_a?(Hash) && %w[locator tag].all? { |key| nonempty_str?(value[key]) }

              out = { locator: value['locator'], tag: value['tag'] }
              attach_hidden_box_extras(out, value)
              out
            end

            def attach_hidden_box_extras(out, value)
              out[:style] = value['style'] if nonempty_str?(value['style'])
              out[:image] = parse_hidden_image(value['image']) if value['image'].is_a?(Hash)
              out[:empty] = true if value['empty'] == true
            end

            def parse_hidden_image(raw)
              out = {}
              IMAGE_KEYS.each { |key| out[key.to_sym] = raw[key] if nonempty_str?(raw[key]) }
              out
            end

            def finite_num?(val)
              val.is_a?(Numeric) && val.finite?
            end

            def finite_positive?(val)
              finite_num?(val) && val.positive?
            end

            def finite_nonneg?(val)
              finite_num?(val) && val >= 0
            end

            def nonempty_str?(val)
              val.is_a?(String) && !val.empty?
            end

            def bool?(val)
              [true, false].include?(val)
            end
          end

          # Structured sub-parsers for countMismatch and repeated-request records.
          module CountAndRepeatParsers
            COUNT_SOURCES = %w[assertion locator-count].freeze
            MATCHED_FROM = %w[snapshot-targets selector-replay].freeze
            UNREADABLE_REASONS = %w[unsupported-selector no-snapshot count-mismatch browser-unavailable].freeze

            module_function

            def parse_count_mismatch(value)
              return nil unless valid_count_mismatch?(value)

              out = { locator: value['locator'], expected: value['expected'],
                      received: value['received'], source: value['source'] }
              attach_count_details(out, value)
              out
            end

            def valid_count_mismatch?(value)
              value.is_a?(Hash) && DetailParsers.nonempty_str?(value['locator']) &&
                DetailParsers.finite_num?(value['expected']) && DetailParsers.finite_num?(value['received']) &&
                COUNT_SOURCES.include?(value['source'])
            end

            def attach_count_details(out, value)
              out[:selector] = value['selector'] if DetailParsers.nonempty_str?(value['selector'])
              matched = parse_count_matches(value['matched'])
              out[:matched] = matched unless matched.empty?
              attach_count_enums(out, value)
            end

            def attach_count_enums(out, value)
              out[:matchedTotal] = value['matchedTotal'] if DetailParsers.finite_num?(value['matchedTotal'])
              out[:matchedFrom] = value['matchedFrom'] if MATCHED_FROM.include?(value['matchedFrom'])
              out[:unreadable] = value['unreadable'] if UNREADABLE_REASONS.include?(value['unreadable'])
            end

            def parse_count_matches(raw)
              return [] unless raw.is_a?(Array)

              raw.filter_map { |entry| build_count_match(entry) }
            end

            def build_count_match(entry)
              return nil unless entry.is_a?(Hash) && DetailParsers.nonempty_str?(entry['tag'])

              out = { tag: entry['tag'] }
              copy_nonempty_fields(out, entry, %w[classes text path])
              out[:inForm] = true if entry['inForm'] == true
              out
            end

            def copy_nonempty_fields(out, source, keys)
              keys.each { |key| out[key.to_sym] = source[key] if DetailParsers.nonempty_str?(source[key]) }
            end

            def parse_repeated(value)
              return [] unless value.is_a?(Array)

              value.filter_map { |entry| build_repeated_entry(entry) }
            end

            def build_repeated_entry(entry)
              return nil unless valid_repeated_header?(entry)

              count = ActionParser.coerce_number(entry['count'])
              return nil if count.nil? || count < 2

              out = { method: entry['method'], path: entry['path'], count: count }
              attach_repeated_metrics(out, entry)
              out
            end

            def valid_repeated_header?(entry)
              entry.is_a?(Hash) && entry['method'].is_a?(String) && entry['path'].is_a?(String)
            end

            def attach_repeated_metrics(out, entry)
              status = ActionParser.coerce_number(entry['status'])
              out[:status] = status if status&.positive?
              out[:type] = entry['type'] if DetailParsers.nonempty_str?(entry['type'])
              millis = ActionParser.coerce_number(entry['ms'])
              out[:ms] = millis if !millis.nil? && millis >= 0
            end
          end

          # Parses structured TRACE JSON lines emitted by the sandbox trace reader.
          module Parser
            DIAGNOSTIC_FIELDS = [
              [:missingText, 'missingText', DetailParsers, :parse_missing_text],
              [:readContradiction, 'readContradiction', DetailParsers, :parse_read_contradiction],
              [:hiddenBox, 'hiddenBox', DetailParsers, :parse_hidden_box],
              [:countMismatch, 'countMismatch', CountAndRepeatParsers, :parse_count_mismatch],
              [:timeoutTiming, 'timeoutTiming', DetailParsers, :parse_timeout_timing]
            ].freeze

            module_function

            def parse_trace_artifacts(stdout)
              out = []
              stdout.to_s.split("\n", -1).each do |line|
                next unless line.start_with?('TRACE ')

                parsed = parse_trace_line(line.delete_prefix('TRACE '))
                out << parsed if parsed
              end
              out
            end

            def parse_trace_line(json_text)
              raw = JSON.parse(json_text)
              return nil unless raw.is_a?(Hash)

              assemble_artifact(raw)
            rescue JSON::ParserError
              nil
            end

            def assemble_artifact(raw)
              artifact = base_artifact(raw)
              attach_optional_fields(artifact, raw)
              attach_diagnostic_fields(artifact, raw)
              artifact
            end

            def base_artifact(raw)
              {
                spec: raw['spec'].is_a?(String) ? raw['spec'] : nil,
                line: raw['line'].is_a?(Numeric) ? raw['line'] : 0,
                requests: Array(raw['requests']).filter_map { |req| parse_trace_request(req) },
                console: Array(raw['console']).map(&:to_s),
                actions: ActionParser.parse_actions(raw['actions'])
              }
            end

            def attach_optional_fields(artifact, raw)
              artifact[:dir] = raw['dir'] if DetailParsers.nonempty_str?(raw['dir'])
              set_if_present(artifact, :lead, parse_trace_request(raw['lead']))
              set_if_present(artifact, :lastAction, ActionParser.parse_last_action(raw['lastAction']))
              attach_context_fields(artifact, raw)
            end

            def attach_context_fields(artifact, raw)
              others = ActionParser.parse_other_contexts(raw['otherContexts'])
              artifact[:otherContexts] = others unless others.empty?
              artifact[:unattributed] = true if raw['unattributed'] == true
            end

            def attach_diagnostic_fields(artifact, raw)
              DIAGNOSTIC_FIELDS.each do |sym_key, json_key, mod, method_name|
                set_if_present(artifact, sym_key, mod.public_send(method_name, raw[json_key]))
              end
              repeated = CountAndRepeatParsers.parse_repeated(raw['repeated'])
              artifact[:repeated] = repeated unless repeated.empty?
            end

            def set_if_present(target, key, value)
              target[key] = value unless value.nil?
            end

            def parse_trace_request(value)
              return nil unless value.is_a?(Hash)

              req = { method: value['method'].to_s, path: value['path'].to_s,
                      status: ActionParser.coerce_number(value['status']) || 0 }
              copy_request_strings(req, value)
              copy_request_flags(req, value)
              req
            end

            def copy_request_strings(req, value)
              %w[failure sent got type authorization context pageId].each do |key|
                req[key.to_sym] = value[key] if DetailParsers.nonempty_str?(value[key])
              end
            end

            def copy_request_flags(req, value)
              started = ActionParser.coerce_number(value['startedAt'])
              req[:startedAt] = started unless started.nil?
              req[:sentAuthorization] = true if value['sentAuthorization'] == true
              req[:sentCookie] = true if value['sentCookie'] == true
            end
          end
        end
      end
    end
  end
end
