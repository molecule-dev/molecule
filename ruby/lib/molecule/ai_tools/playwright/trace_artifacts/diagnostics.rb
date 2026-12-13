# frozen_string_literal: true

require 'json'
require_relative '../../analysis/support'
require_relative 'constants'
require_relative 'requests'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Specialized trace diagnostics: hidden boxes, count mismatches, missing text, form resets, contradictions.
          module Diagnostics
            IMAGE_SIZE_RULE = /(?:\A|;)\s*(?:width|height|max-width|max-height)\s*:/
            HIDING_RULE = /(?:\A|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/
            FONT_DECODE_FAILURE = /Failed to decode downloaded font:\s*(\S+)\s*\|\s*OTS parsing error:\s*(.+?)\s*\z/i
            SFNT_VERSION_RE = /invalid sfntVersion:\s*(\d+)/i
            QUOTED_NAME_ATTR = /\[\s*name\s*=\s*(["'])((?:(?!\1).)*)\1\s*\]/
            BARE_NAME_ATTR = /\[\s*name\s*=\s*([^\s\]]+)\s*\]/
            WRITE_METHOD_RE = /\A(?:POST|PUT|PATCH)\z/

            module_function

            def hidden_box_note(items)
              box = Array(items).find { |item| !Analysis::Support.fetch_key(item, :hiddenBox).nil? }
              box = box ? Analysis::Support.fetch_key(box, :hiddenBox) : nil
              return nil if box.nil?

              format_hidden_box(box)
            end

            def format_hidden_box(box)
              element = "`#{Analysis::Support.fetch_key(box, :locator)}`"
              style = Analysis::Support.fetch_key(box, :style)
              return hidden_style_sentence(element, style) if style && HIDING_RULE.match?(style)

              image = Analysis::Support.fetch_key(box, :image)
              return hidden_image_sentence(element, image) if image
              return hidden_empty_sentence(element) if Analysis::Support.fetch_key(box, :empty) == true

              nil
            end

            def hidden_style_sentence(element, style)
              "#{element} resolved but Playwright calls it hidden: its own inline style sets `#{style}`. " \
                'Remove that declaration (or the rule that sets it) so the element has a box.'
            end

            def hidden_image_sentence(element, image)
              shown = image_markup(image)
              class_name = Analysis::Support.fetch_key(image, :className)
              style = Analysis::Support.fetch_key(image, :style)
              sized = !class_name.nil? || (!style.nil? && IMAGE_SIZE_RULE.match?(style))
              return sized_image_sentence(element, shown, class_name) if sized

              unsized_image_sentence(element, shown)
            end

            def sized_image_sentence(element, shown, class_name)
              rule = class_name.nil? ? 'its inline size' : "`#{class_name}`"
              "#{element} resolved but Playwright calls it hidden: its box has no size, and its only content " \
                "is #{shown}. That image declares a size (#{rule}), so the rule is not applying on this page " \
                '— check that the stylesheet defining it is actually loaded (a supplied theme has to be linked ' \
                'in index.html, not only imported) and that the class name is spelled the way the theme defines it.'
            end

            def unsized_image_sentence(element, shown)
              "#{element} resolved but Playwright calls it hidden: the element's box is empty, and its only " \
                "content is #{shown} — an image with no CSS size. An <img> takes its size from CSS or from the " \
                'file; an SVG that declares only a viewBox has no intrinsic size, and a width/height ATTRIBUTE ' \
                "loses to any stylesheet rule (Tailwind's preflight, which the scaffold's index.css imports, " \
                'sets img { max-width: 100%; height: auto }). Give the image a CSS width/height — a class the ' \
                "supplied theme already defines for it, or style={{ height: #{Constants::ELLIPSIS} }} — rather " \
                'than changing the SVG or rasterising it to PNG.'
            end

            def hidden_empty_sentence(element)
              "#{element} resolved but Playwright calls it hidden: the element has no text and no children, " \
                'so its box has zero size. Give it content or an explicit width/height.'
            end

            def image_markup(image)
              pairs = [
                ['src', :src], ['alt', :alt], ['width', :width],
                ['height', :height], ['class', :className], ['style', :style]
              ]
              attrs = pairs.filter_map do |attr, key|
                val = Analysis::Support.fetch_key(image, key)
                "#{attr}=\"#{val}\"" unless val.nil?
              end
              attrs.empty? ? '<img>' : "<img #{attrs.join(' ')}>"
            end

            # Explains count assertions with the elements preserved in the trace.
            module CountDiagnostics
              def count_mismatch_sentence(mismatch)
                expected = Analysis::Support.fetch_key(mismatch, :expected)
                received = Analysis::Support.fetch_key(mismatch, :received)
                locator = Analysis::Support.fetch_key(mismatch, :locator)
                counted = "the failing assertion counted `#{locator}`: #{received} matched where " \
                          "#{expected} #{expected == 1 ? 'was' : 'were'} expected"
                matched = Analysis::Support.fetch_key(mismatch, :matched)
                total = Analysis::Support.fetch_key(mismatch, :matchedTotal)
                return format_matched_counts(counted, mismatch, matched, total) if matched && total

                format_unreadable_count(counted, Analysis::Support.fetch_key(mismatch, :unreadable))
              end

              def format_matched_counts(counted, mismatch, matched, total)
                extra = total - matched.length
                how = if Analysis::Support.fetch_key(mismatch, :matchedFrom) == 'snapshot-targets'
                        noun = total == 1 ? 'match' : 'matches'
                        "the trace's failure snapshot marks the assertion's #{total} #{noun}"
                      else
                        "the selector replayed against the trace's failure snapshot matched #{total}"
                      end
                tail = extra.positive? ? "; and #{extra} more" : ''
                "#{counted}; #{how}: #{matched.map { |entry| count_match_sentence(entry) }.join('; ')}#{tail}"
              end

              def count_match_sentence(match)
                cls = Analysis::Support.fetch_key(match, :classes)
                classes = cls.nil? ? '' : ".#{cls.strip.split(/\s+/).join('.')}"
                text = Analysis::Support.fetch_key(match, :text)
                text_part = text.nil? ? '' : " \"#{text}\""
                where = count_match_where(match)
                "`#{Analysis::Support.fetch_key(match, :tag)}#{classes}`#{text_part}#{where}"
              end

              def count_match_where(match)
                path = Analysis::Support.fetch_key(match, :path)
                in_form = Analysis::Support.fetch_key(match, :inForm) == true
                parts = []
                parts << "in `#{path}`" unless path.nil?
                parts << 'inside a form' if in_form
                parts.empty? ? '' : " (#{parts.join(', ')})"
              end

              def format_unreadable_count(counted, reason)
                "#{counted}. #{UNREADABLE_COUNT.fetch(reason, UNREADABLE_COUNT[:default])}"
              end

              UNREADABLE_COUNT = {
                'unsupported-selector' => 'The trace records the locator and the count but not the elements ' \
                                          "it selected (a browser's own CSS query cannot express that " \
                                          "locator for the failure snapshot), so read that helper's " \
                                          'selector against the page yourself',
                'browser-unavailable' => 'The failure snapshot could not be replayed because the ' \
                                         "project's Playwright module or the recorded browser's executable " \
                                         'was not available, so the matched elements are not named — read ' \
                                         "that helper's selector against the page yourself",
                'count-mismatch' => "The failure snapshot's DOM replayed to a different count, so it is not " \
                                    'evidence for this assertion and the matched elements are not named',
                default: 'The trace recorded no readable DOM snapshot at the failure, ' \
                         'so the matched elements are not named'
              }.freeze

              def count_mismatch_note(items)
                list = Array(items)
                return nil if list.empty?
                return nil unless list.all? { |item| !Analysis::Support.fetch_key(item, :countMismatch).nil? }

                'No listed request failed — none got a 4xx/5xx or a network error. Every failure here is a ' \
                  'COUNT over a locator, and each row names the locator the trace recorded and the elements ' \
                  'its failure snapshot held. Read the extra element and the selector before changing the ' \
                  'request or the API: a match that sits inside another element (a form, a wrapper) is the ' \
                  'selector reaching it, not the list rendering it.'
              end
            end

            include CountDiagnostics
            extend CountDiagnostics
          end

          # Form-reset, missing-text, read-contradiction, console, stall, transport, and silence helpers.
          module SignalDetectors
            NAVIGATION_OPERATIONS = %w[goto waitForURL waitForLoadState reload].to_set.freeze
            NETWORK_ERROR = /\bnet::ERR_[A-Z0-9_]+\b/

            module_function

            # Ties form and text assertions to the actions and requests that preceded them.
            module FormEvidence
              def missing_text_sentence(missing)
                unless missing[:dropped] == true
                  return "The response #{missing[:method]} #{missing[:path]} contained \"#{missing[:text]}\"."
                end

                "The API returned \"#{missing[:text]}\" (in #{missing[:method]} #{missing[:path]}), but the page " \
                  'did not render it — the page drops it before rendering (a slice/filter/limit in the component ' \
                  'that renders that list); find where that response is mapped.'
              end

              def read_contradiction_sentence(contradiction)
                "The server answered `#{contradiction[:field]}`: #{contradiction[:writeValue]} to " \
                  "#{Formatting.request_label(contradiction[:write])} and `#{contradiction[:field]}`: " \
                  "#{contradiction[:readValue]} to #{Formatting.request_label(contradiction[:read])} — the read " \
                  'route does not see the viewer (a missing auth/optional-auth middleware on that route, or a ' \
                  "different user); check the route's middleware, not the page."
              end

              def form_reset_of(item)
                requests = Array(item.dig(:lastAction, :requests)) + Array(item[:requests])
                Array(item[:actions]).each do |action|
                  reset = find_reset_for_action(action, requests)
                  return reset if reset
                end
                nil
              end

              def find_reset_for_action(action, requests)
                return nil if action[:selector].nil? || action[:value].nil? || action[:value].empty?

                field = field_name_of(action[:selector])
                return nil if field.nil?

                submitted = earliest_empty_submit(action, field, requests)
                return unless submitted

                { value: action[:value], selector: action[:selector], field: field,
                  request: submitted }
              end

              def field_name_of(selector)
                quoted = Diagnostics::QUOTED_NAME_ATTR.match(selector)
                return quoted[2].empty? ? nil : quoted[2] if quoted

                bare = Diagnostics::BARE_NAME_ATTR.match(selector)
                bare ? bare[1] : nil
              end

              def earliest_empty_submit(action, field, requests)
                best = nil
                requests.each do |req|
                  next unless matching_empty_submit?(action, field, req)

                  best = req if earlier_request?(req, best)
                end
                best
              end

              def matching_empty_submit?(action, field, req)
                return false unless Diagnostics::WRITE_METHOD_RE.match?(req[:method]) && req[:sent]
                return false if req[:startedAt].is_a?(Numeric) && req[:startedAt] < action[:start]
                return false if different_page?(action[:pageId], req[:pageId])

                body_carries_empty_field?(req[:sent], field)
              end

              def different_page?(first, second)
                first && second && first != second
              end

              def earlier_request?(req, best)
                return true if best.nil?

                started = req[:startedAt]
                earliest = best[:startedAt]
                started.is_a?(Numeric) && (!earliest.is_a?(Numeric) || started < earliest)
              end

              def body_carries_empty_field?(sent, key)
                read_empty_key(JSON.parse(sent), key, 0) == true
              rescue JSON::ParserError
                false
              end

              def read_empty_key(value, key, level)
                return nil if level > 4
                return scan_empty_collection(value, key, level) if value.is_a?(Array)
                return nil unless value.is_a?(Hash)
                return ['', nil].include?(value[key]) if value.key?(key)

                scan_empty_collection(value.each_value, key, level)
              end

              def scan_empty_collection(items, key, level)
                items.each do |item|
                  found = read_empty_key(item, key, level + 1)
                  return found unless found.nil?
                end
                nil
              end

              def form_reset_sentence(reset)
                "The test typed \"#{reset[:value]}\" into #{reset[:selector]}, but " \
                  "#{Formatting.request_label(reset[:request])} sent \"#{reset[:field]}\": \"\" — the form's state " \
                  'was reset after typing (an effect re-seeding the form from data that changed identity ran again ' \
                  'after the test typed). Seed the form once, not every time that data changes.'
              end
            end

            include FormEvidence
            extend FormEvidence

            def console_line(text)
              normalized = text.to_s.gsub(/\s+/, ' ').strip
              failure = Diagnostics::FONT_DECODE_FAILURE.match(normalized)
              return normalized unless failure && sfnt_version_is_html?(failure[2])

              "#{failure[1]} answered the app's index.html, not a font — the file is missing from " \
                '`app/public/` (or the asset import); copy/import it'
            end

            def sfnt_version_is_html?(reason)
              raw = Diagnostics::SFNT_VERSION_RE.match(reason)&.[](1)
              return false if raw.nil?

              val = raw.to_i
              return false unless val.between?(0, 0xffffffff)

              ((val >> 24) & 0xff) == '<'.ord
            end

            # Identifies stalled page navigation and ranks trace evidence for a failed test.
            module NavigationEvidence
              def navigation_method(operation)
                return nil if operation.nil?

                method = operation.split('.').last
                NAVIGATION_OPERATIONS.include?(method) ? method : nil
              end

              def stalled_navigation(item, report)
                failure = Formatting.run_failure_of(item, Array(report[:failures]))
                method = navigation_method(failure&.[](:operation))
                return nil if method.nil?

                wait = unfinished_action(item[:actions], method)
                return nil if wait.nil?

                assets = stalled_assets_for(item[:requests], wait)
                return nil if assets.empty?

                navigation_stall(failure, wait, assets)
              end

              def unfinished_action(actions, method)
                wait = latest_action_ending(actions, ".#{method}")
                wait if wait && wait[:end].nil?
              end

              def navigation_stall(failure, wait, assets)
                { reported: failure[:operation] || wait[:api], wait:, assets:, budgetMs: failure[:budgetMs] }
              end

              def latest_action_ending(actions, suffix)
                Array(actions).select { |action| action[:api].end_with?(suffix) }.max_by { |action| action[:start] }
              end

              def stalled_assets_for(requests, wait)
                Array(requests).select do |req|
                  Requests.stalled_document_subresource?(req) &&
                    req[:startedAt].is_a?(Numeric) && req[:startedAt] >= wait[:start] - 1
                end
              end

              def trace_row_evidence?(item, report)
                !item[:hiddenBox].nil? || !item[:countMismatch].nil? || !Array(item[:console]).empty? ||
                  trace_request_evidence?(item[:requests]) || !stalled_navigation(item, report).nil?
              end

              def trace_request_evidence?(requests)
                Array(requests).any? do |req|
                  !Requests.static_asset_request?(req) && !Requests.unanswered_request?(req)
                end
              end

              def trace_row_tier(item, earlier, report)
                return 0 if Array(item[:requests]).any? { |req| Requests.failed_request?(req) }
                return 0 unless stalled_navigation(item, report).nil?
                return 1 if Formatting.repeats_earlier_failure?(item, earlier)

                2
              end

              def navigation_never_finished?(item)
                Array(item[:actions]).any? { |action| /\.goto\z/.match?(action[:api]) && action[:end].nil? }
              end
            end

            include NavigationEvidence
            extend NavigationEvidence

            # Identifies navigation failures and missing replies caused by transport errors.
            module TransportEvidence
              def transport_failure(items)
                items.each do |item|
                  hit = transport_failure_for_item(item)
                  return hit if hit
                end
                nil
              end

              def transport_failure_for_item(item)
                failed = Array(item[:requests]).find do |req|
                  Requests.recorded_request_failure?(req) && req[:failure] && NETWORK_ERROR.match?(req[:failure])
                end
                return { error: NETWORK_ERROR.match(failed[:failure])[0], where: failed[:path] } if failed

                console_transport_failure(item)
              end

              def console_transport_failure(item)
                Array(item[:console]).each do |line|
                  err = NETWORK_ERROR.match(line)&.[](0)
                  next if err.nil? || Requests::REQUEST_CANCELLED.match?(err)

                  return { error: err, where: document_path(item[:requests]) }
                end
                nil
              end

              def document_path(requests)
                list = Array(requests)
                doc = list.find { |req| req[:type] == 'document' }
                doc&.dig(:path) || list.dig(0, :path) || 'the page'
              end

              def failed_api_requests(items, api_prefixes)
                groups = {}
                items.each { |item| collect_failed_api_item(item, api_prefixes, groups) }
                groups.values
              end

              def collect_failed_api_item(item, api_prefixes, groups)
                seen = Set.new
                (Array(item[:requests]) + Array(item.dig(:lastAction, :requests))).each do |req|
                  path = failed_api_path(req, api_prefixes)
                  method = req[:method]
                  key = "#{method} #{path}"
                  next if path.nil? || !seen.add?(key)

                  group = groups[key] ||= { method:, path:, count: 0 }
                  group[:count] += 1
                end
              end

              def failed_api_path(req, api_prefixes)
                return if req[:status].to_i.positive? || !Requests.failed_request?(req)

                path = Requests.same_origin_path(req)
                path if path && Requests.api_path?(path, api_prefixes)
              end
            end

            include TransportEvidence
            extend TransportEvidence

            def navigation_timed_out?(item, failures)
              failure = Formatting.run_failure_of(item, failures)
              !failure.nil? && !navigation_method(failure[:operation]).nil?
            end

            def server_silent_reading(requests, navigations, capital)
              what = [silent_requests_clause(requests), silent_loads_clause(navigations)].reject(&:empty?).join(' and ')
              "#{capital ? 'The' : 'the'} trace recorded incomplete requests or page loads: #{what}. " \
                'This does not identify whether the cause is in the server, network, or browser.'
            end

            def silent_requests_clause(requests)
              return '' if requests.empty?

              shown = requests.first(3).map { |row| silent_request_label(row) }
              total = requests.length
              more = " and #{total - shown.length} more" if total > shown.length
              noun = total == 1 ? 'request' : 'requests'
              "#{total} API #{noun} failed without a response (#{shown.join(', ')}#{more})"
            end

            def silent_request_label(row)
              count = row[:count]
              "#{row[:method]} #{row[:path]}#{" #{Constants::TIMES}#{count}" if count > 1}"
            end

            def silent_loads_clause(navigations)
              return '' if navigations.zero?

              "#{navigations} page #{navigations == 1 ? 'load' : 'loads'} never finished"
            end

            def request_loop_sentence(group, file)
              count_text = Formatting.format_us_integer(group[:count])
              target = file.nil? ? 'the component that fetches it.' : "`#{file}`."
              "`#{group[:method]} #{group[:path]}` was sent #{count_text} times in this test — a render loop: " \
                'an effect whose dependency changes on every render (an object/array/function created in render, ' \
                "or state the effect itself sets) re-fetches forever; read #{target}"
            end

            def call_site_of(group, call_sites)
              sites = Array(call_sites)
              method, path = group.values_at(:method, :path)
              same_method = sites.select { |site| site[:method] == method }
              exact = same_method.find { |site| site[:path] == path }
              return exact[:file] if exact

              matched = same_method.find { |site| Requests.same_trace_path?(site[:path], path) }
              matched&.dig(:file)
            end
          end
        end
      end
    end
  end
end
