# frozen_string_literal: true

require_relative '../../analysis/support'
require_relative 'auth_analysis'
require_relative 'constants'
require_relative 'diagnostics'
require_relative 'requests'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Formats individual trace rows for failure_trace_note.
          module RowBuilder
            module_function

            def build_rows(traced, stalls, failures)
              rows = []
              stale_count = 0
              traced.each_with_index do |item, idx|
                row_text, stale = format_row(item, idx, stalls[idx], failures)
                stale_count += 1 if stale
                rows << row_text
              end
              [rows, stale_count]
            end

            def format_row(item, idx, stall, failures)
              state = build_row_state(item, stall)
              parts = []
              parts << Diagnostics.count_mismatch_sentence(item[:countMismatch]) if item[:countMismatch]
              stale = append_lead_or_action(item, state, parts)
              append_request_buckets(item, state, parts)
              append_console_and_contexts(item, parts)
              append_hidden_box_fallback(item, parts)
              where = Formatting.failure_where_of(item, failures)
              dash = " #{Constants::EM_DASH} "
              ["  #{idx + 1}. #{where}#{dash}#{parts.join(dash)}", stale]
            end

            def append_hidden_box_fallback(item, parts)
              return unless parts.empty? && item[:hiddenBox]

              parts << 'the failing assertion resolved its locator and Playwright calls the element hidden'
            end

            def build_row_state(item, stall)
              stalled = stall ? stall[:assets] : []
              pending_assets = pending_subresources(item, stalled)
              step = item[:lastAction]
              step_reqs = stall.nil? ? step_requests(step, pending_assets) : []
              { stall:, stalled:, pending_assets:, step:, step_reqs:, remaining: remaining_requests(item, step_reqs),
                room: Constants::MAX_TRACE_NOTE_REQUESTS }
            end

            def pending_subresources(item, stalled)
              stalled_keys = stalled.to_set { |req| Requests.request_key(req) }
              Array(item[:requests]).select do |req|
                Requests.stalled_document_subresource?(req) && !stalled_keys.include?(Requests.request_key(req))
              end
            end

            def step_requests(step, pending_assets)
              return [] unless step

              pending_keys = pending_assets.to_set { |req| Requests.request_key(req) }
              Array(step[:requests]).reject { |req| pending_keys.include?(Requests.request_key(req)) }
            end

            def remaining_requests(item, step_reqs)
              lead_key = item[:lead] ? Requests.request_key(item[:lead]) : nil
              step_keys = step_reqs.to_set { |req| Requests.request_key(req) }
              Array(item[:requests]).reject do |req|
                Requests.static_asset_request?(req) ||
                  (!lead_key.nil? && Requests.request_key(req) == lead_key) ||
                  step_keys.include?(Requests.request_key(req))
              end
            end

            # Describes the final action and the requests and navigation that followed.
            module ActionEvidence
              def append_lead_or_action(item, state, parts)
                return append_step_section(item, state, parts) if state[:step] && state[:stall].nil?

                append_lead_section(item, state, parts) if item[:lead]
                false
              end

              def append_step_section(item, state, parts)
                step = state[:step]
                head = "the test's last action was #{step[:api]} at #{Formatting.action_clock(item, step[:start])}"
                stale = stale_route?(step, state[:step_reqs])
                append_step_requests(item, state, head, stale, parts)
                append_navigation_outcome(step, parts) if !stale && !step[:pageAfter].nil?
                append_logout_note(step, state[:step_reqs], parts)
                stale
              end

              def stale_route?(step, step_reqs)
                before, after = step.values_at(:pageBefore, :pageAfter)
                step_reqs.empty? && !before.nil? && !after.nil? && before != after
              end

              def append_step_requests(item, state, head, stale, parts)
                parts << if stale
                           stale_route_clause(head, state[:step][:pageBefore], state[:step][:pageAfter])
                         elsif state[:step_reqs].empty?
                           "#{head}, and it sent no request"
                         else
                           "#{head}, and it sent #{show_step_requests(item, state)}"
                         end
              end

              def show_step_requests(item, state)
                shown = Formatting.collapse_requests(state[:step_reqs], item[:repeated]).first(state[:room])
                state[:room] -= shown.length
                shown.map { |entry| Formatting.shown_request(entry, Constants::TRACE_NOTE_LEAD_GOT_CHARS) }.join('; ')
              end

              def stale_route_clause(head, page_before, page_after)
                "#{head}, and it sent no request — the page moved from #{page_before} to #{page_after}. " \
                  'The page changed route but fetched nothing new, so it is still showing the previous ' \
                  "route's data: check how the page reads the route (a param the route does not define " \
                  'is always undefined; a missing effect dependency on the route means the fetch never ' \
                  're-runs), not the markup or the CSS'
              end

              def append_navigation_outcome(step, parts)
                parts << if !step[:pageBefore].nil? && step[:pageBefore] != step[:pageAfter]
                           "the page then navigated to #{step[:pageAfter]}"
                         else
                           "the page stayed at #{step[:pageAfter]}"
                         end
              end

              def append_logout_note(step, step_reqs, parts)
                last = step_reqs.last
                return unless last && last[:status].to_i.between?(400, 499) && AuthAnalysis.logout_request?(last)
                return unless !step[:pageBefore].nil? && step[:pageBefore] == step[:pageAfter]

                parts << AuthAnalysis.logout_ignored_sentence(last, step[:pageAfter])
              end

              def append_lead_section(item, state, parts)
                lead_shown = Formatting.collapse_requests([item[:lead]], item[:repeated]).first
                parts << if lead_shown.nil?
                           Formatting.lead_request_line(item[:lead])
                         else
                           "the failing step sent #{Formatting.shown_request(lead_shown, Constants::TRACE_NOTE_LEAD_GOT_CHARS)}"
                         end
                state[:room] -= 1
              end
            end

            include ActionEvidence
            extend ActionEvidence

            # Groups the remaining network requests and browser evidence on a trace row.
            module RequestBuckets
              def append_request_buckets(item, state, parts)
                failed = state[:remaining].select { |req| Requests.failed_request?(req) }
                unanswered = state[:remaining].select { |req| Requests.unanswered_request?(req) }
                answered = state[:remaining].reject do |req|
                  Requests.failed_request?(req) || Requests.unanswered_request?(req)
                end
                append_failed_bucket(item, failed, state, parts)
                append_stalled_and_pending(state, parts)
                append_unanswered_bucket(unanswered, state, parts)
                append_answered_bucket(item, answered, state, parts)
              end

              def append_failed_bucket(item, failed, state, parts)
                return if failed.empty?

                shown = Formatting.collapse_requests(failed, item[:repeated]).first(state[:room])
                state[:room] -= shown.length
                parts << "failed: #{shown.map { |entry| Formatting.shown_request(entry) }.join('; ')}"
              end

              def append_stalled_and_pending(state, parts)
                stalled = take_requests(state, :stalled)
                parts << stalled_clause(stalled, state[:stall]) unless stalled.empty?
                pending = take_requests(state, :pending_assets)
                return if pending.empty?

                parts << 'had no recorded response when the test ended; that alone does not establish the cause: ' \
                         "#{pending.map { |req| Formatting.request_label(req) }.join('; ')}"
              end

              def take_requests(state, key)
                shown = state[key].first(state[:room])
                state[:room] -= shown.length
                shown
              end

              def stalled_clause(shown, stall)
                budget = stall&.dig(:budgetMs)
                budget_str = budget.nil? ? '' : " of the suite's #{(budget / 1000.0).round} s per-test budget"
                "never finished: #{shown.map { |req| Formatting.request_label(req) }.join('; ')} — a document " \
                  "subresource with no response, still in flight when the #{stall&.dig(:reported) || 'navigation'} " \
                  "wait ran out#{budget_str}"
              end

              def append_unanswered_bucket(unanswered, state, parts)
                return unless !unanswered.empty? && state[:room].positive?

                shown = unanswered.first(state[:room])
                state[:room] -= shown.length
                parts << 'no response recorded — possibly still in flight when the test ended or cancelled; ' \
                         "that alone does not establish the cause: #{shown.map do |req|
                           Formatting.request_label(req)
                         end.join('; ')}"
              end

              def append_answered_bucket(item, answered, state, parts)
                return unless !answered.empty? && state[:room].positive?

                label = answered_label(state)
                shown = Formatting.collapse_requests(answered, item[:repeated]).first(state[:room])
                parts << "#{label}: #{shown.map { |entry| Formatting.shown_request(entry) }.join('; ')}"
              end

              def answered_label(state)
                if state[:step] && state[:stall].nil? && state[:step_reqs].empty?
                  return 'also answered (started before the action)'
                end

                'answered'
              end

              def append_console_and_contexts(item, parts)
                unless Array(item[:console]).empty?
                  lines = item[:console].first(2).map { |text| SignalDetectors.console_line(text)[0, 160] }.join(' | ')
                  parts << "console: #{lines}"
                end
                append_other_contexts(item[:otherContexts], parts)
              end

              def append_other_contexts(contexts, parts)
                others = Array(contexts).reject { |ctx| Array(ctx[:requests]).empty? }
                others.first(2).each_with_index do |ctx, idx|
                  label = context_label(idx)
                  parts << "#{label}: #{ctx[:requests].first(2).map { |req| Formatting.request_line(req) }.join('; ')}"
                end
              end

              def context_label(index)
                return 'another browser context the test opened' unless index.zero?

                'a second browser context, opened by the test for set-up and not the page the assertion ran on'
              end
            end

            include RequestBuckets
            extend RequestBuckets
          end

          # Synthesizes lead paragraphs, trace rows, and closing guidance for failure_trace_note.
          module NoteBuilder
            RQ = Constants::RIGHT_QUOTE

            module_function

            def failure_trace_note(items, target, earlier_failures = [], api_prefixes = [], report = {})
              list = Array(items)
              norm_report = normalize_report(report)
              timed, rest = list.partition { |item| !item[:timeoutTiming].nil? }
              unless timed.empty?
                return format_timed_note(timed, rest,
                                         { target:, earlier_failures:, api_prefixes:, report: norm_report })
              end

              build_evidence_note(list, target, earlier_failures, api_prefixes, norm_report)
            end

            def normalize_report(report)
              return {} unless report.is_a?(Hash)

              {
                failures: Array(Analysis::Support.fetch_key(report, :failures)),
                productionBuildAdvised: Analysis::Support.fetch_key(report, :productionBuildAdvised) == true,
                authEndpoints: Array(Analysis::Support.fetch_key(report, :authEndpoints)),
                callSites: Array(Analysis::Support.fetch_key(report, :callSites))
              }
            end

            def format_timed_note(timed, rest, context)
              target, earlier_failures, api_prefixes, report = context.values_at(
                :target, :earlier_failures, :api_prefixes, :report
              )
              timing_note = timed.first(Constants::MAX_TRACE_NOTE_TESTS).map do |item|
                format_single_timeout(item, report[:failures])
              end.join("\n")
              other = failure_trace_note(rest, target, earlier_failures, api_prefixes, report)
              other.nil? ? timing_note : "#{timing_note}\n\n#{other}"
            end

            def format_single_timeout(item, failures)
              timing = item[:timeoutTiming]
              slowest = timing[:slowest].map { |req| format_slowest_req(req) }.join('; ')
              "`#{Formatting.failure_where_of(item, failures)}` hit its whole-test timeout. Its browser record " \
                "shows #{sec(timing[:responseWaitMs])} s of its #{sec(timing[:budgetMs])} s budget waiting for " \
                "server responses (overlapping waits counted once). Slowest requests: #{slowest}. Re-run only " \
                "the timed-out tests against the same build and URL with the suite#{RQ}s normal settings before " \
                'changing the app. Do not remove a session hold or service worker to fix this server wait. ' \
                'These response clocks include network and server queueing; they do not identify server CPU time ' \
                'or prove the app is correct.'
            end

            def format_slowest_req(req)
              "`#{Analysis::Support.redact_secrets(Formatting.request_label(req))}` #{Constants::ARROW} " \
                "#{req[:status]}: #{sec(req[:waitMs])} s waiting for the response (#{sec(req[:totalMs])} s total)"
            end

            def sec(millis)
              format('%.2f', millis / 1000.0)
            end

            def build_evidence_note(items, target, earlier_failures, api_prefixes, report)
              candidates = items.select { |item| SignalDetectors.trace_row_evidence?(item, report) }
              return nil if candidates.empty?

              traced = select_top_traces(candidates, earlier_failures, report)
              ctx = analyze_traced_set(candidates, traced, target, api_prefixes, report)
              assemble_full_note(ctx)
            end

            # Selects distinct failures and gathers the observations used in the note.
            module TraceSelection
              def select_top_traces(candidates, earlier_failures, report)
                ranked = candidates.each_with_index.sort_by do |item, idx|
                  [SignalDetectors.trace_row_tier(item, earlier_failures, report), idx]
                end
                seen = Set.new
                ranked.lazy.filter_map do |item, idx|
                  where = item[:spec].nil? ? "##{idx}" : Formatting.failure_where_of(item, report[:failures])
                  item if seen.add?(where)
                end.first(Constants::MAX_TRACE_NOTE_TESTS)
              end

              def analyze_traced_set(candidates, traced, target, api_prefixes, report)
                stalls = traced.map { |item| SignalDetectors.stalled_navigation(item, report) }
                rows, stale_rows = RowBuilder.build_rows(traced, stalls, report[:failures])
                {
                  candidates:, traced:, target:, api_prefixes:, report:, stalls:, rows:, stale_rows:,
                  **network_evidence(traced, api_prefixes, report[:failures]),
                  transport: compute_transport(candidates), all_unattributed: all_unattributed?(traced)
                }
              end

              def all_unattributed?(items)
                items.all? { |item| item[:unattributed] == true }
              end

              def network_evidence(traced, api_prefixes, failures)
                {
                  failed_reqs: traced.flat_map do |item|
                    Array(item[:requests]).select do |r|
                      Requests.failed_request?(r)
                    end
                  end,
                  missing_prefix: OriginAndPrefix.missing_api_prefix_requests(traced, api_prefixes),
                  silent_api: SignalDetectors.failed_api_requests(traced, api_prefixes),
                  silent_navs: traced.count { |item| SignalDetectors.navigation_timed_out?(item, failures) }
                }
              end

              def compute_transport(candidates)
                return nil unless !candidates.empty? && candidates.all? do |item|
                  SignalDetectors.navigation_never_finished?(item)
                end

                SignalDetectors.transport_failure(candidates)
              end
            end

            include TraceSelection
            extend TraceSelection

            def assemble_full_note(ctx)
              leads = NoteLeads.build_leads(ctx)
              header = note_header(ctx[:target], ctx[:all_unattributed])
              more = more_failures_line(ctx[:candidates], ctx[:traced], ctx[:report][:failures])
              closing = NoteClosing.build_closing(ctx)
              "#{leads}#{header}#{ctx[:rows].join("\n")}#{more}\n#{closing}"
            end

            def note_header(target, all_unattributed)
              detail = if all_unattributed
                         '(what each page sent and got — the requests their contexts recorded, with no claim about ' \
                           'which action caused them, then the ones that failed, the ones that got no response, and ' \
                           "the last answered ones):\n"
                       else
                         "(what each page sent and got — first what the test's last action sent and where the page " \
                           'went next, then the requests that failed, the ones that got no response, and its last ' \
                           "answered ones):\n"
                       end
              "The platform read the failing tests' own Playwright traces from the run against #{target} #{detail}"
            end

            def more_failures_line(candidates, traced, failures)
              distinct = candidates.each_with_index.to_set do |item, idx|
                item[:spec].nil? ? "##{idx}" : Formatting.failure_where_of(item, failures)
              end
              extra = distinct.size - traced.length
              extra.positive? ? "\n  #{Constants::ELLIPSIS} and #{extra} more traced failures" : ''
            end
          end

          # Builds ordered lead paragraphs for failure_trace_note.
          module NoteLeads
            module_function

            def build_leads(ctx)
              [
                server_silent_lead(ctx), loop_lead(ctx), read_contradiction_lead(ctx),
                form_reset_lead(ctx), missing_text_lead(ctx), transport_lead(ctx),
                setup_origin_lead(ctx), stalled_lead(ctx), stale_route_lead(ctx)
              ].join
            end

            def server_silent_lead(ctx)
              return '' if ctx[:silent_api].length < 2

              "#{SignalDetectors.server_silent_reading(ctx[:silent_api], ctx[:silent_navs], true)}\n\n"
            end

            def loop_lead(ctx)
              group = ctx[:traced].flat_map { |item| Array(item[:repeated]) }
                                  .select { |grp| grp[:count] >= Constants::TRACE_NOTE_LOOP_REPEATS }
                                  .max_by { |grp| grp[:count] }
              return '' if group.nil?

              file = SignalDetectors.call_site_of(group, ctx[:report][:callSites])
              "#{SignalDetectors.request_loop_sentence(group, file)}\n\n"
            end

            def read_contradiction_lead(ctx)
              seen = {}
              ctx[:traced].each do |item|
                con = item[:readContradiction]
                next if con.nil?

                method, path = con.fetch(:write).values_at(:method, :path)
                seen["#{con[:field]}\0#{method} #{path}"] = con
              end
              lead_sentences(seen, SignalDetectors.method(:read_contradiction_sentence))
            end

            def form_reset_lead(ctx)
              seen = {}
              ctx[:traced].filter_map { |item| SignalDetectors.form_reset_of(item) }.each do |reset|
                method, path = reset.fetch(:request).values_at(:method, :path)
                seen["#{method} #{path}\0#{reset[:field]}"] = reset
              end
              lead_sentences(seen, SignalDetectors.method(:form_reset_sentence))
            end

            def missing_text_lead(ctx)
              by_resp = {}
              ctx[:traced].each do |item|
                missing = item[:missingText]
                next if missing.nil?

                key = "#{missing[:method]} #{missing[:path]}\0#{missing[:text]}"
                previous = by_resp[key]
                by_resp[key] = missing if prefer_missing_text?(previous, missing)
              end
              lead_sentences(by_resp, SignalDetectors.method(:missing_text_sentence))
            end

            def prefer_missing_text?(previous, current)
              previous.nil? || (previous[:dropped] != true && current[:dropped] == true)
            end

            def lead_sentences(entries, formatter)
              return '' if entries.empty?

              "#{entries.values.first(2).map(&formatter).join(' ')}\n\n"
            end

            # Wording for transport, navigation, and origin-level evidence.
            module NavigationLeads
              def transport_lead(ctx)
                transport = ctx[:transport]
                return '' if transport.nil?

                'Every failure this run traced is the same browser TRANSPORT failure: `page.goto` timed out ' \
                  "because the document at #{transport[:where]} ended `#{transport[:error]}` — the page never " \
                  "loaded, so none of these failures is the app's code or a selector. " \
                  "#{transport_hint(transport[:error])}Fix the server before the app.\n\n"
              end

              def transport_hint(error)
                return '' unless error == 'net::ERR_CONTENT_DECODING_FAILED'

                'A body whose gzip `content-encoding` no longer matches its bytes does this; a ' \
                  '`vite preview` over a build must be started with ' \
                  '`MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`. '
              end

              def setup_origin_lead(ctx)
                first = OriginAndPrefix.foreign_origin_api_requests(ctx[:traced], ctx[:api_prefixes]).first
                first.nil? ? '' : OriginAndPrefix.foreign_origin_sentence(first, ctx[:target])
              end

              def stalled_lead(ctx)
                transport, stalls = ctx.values_at(:transport, :stalls)
                return '' if !transport.nil? || !stalls.all?

                assets = stalled_asset_labels(stalls)
                return '' if assets.empty?

                waits = stalls.map { |stall| stall[:reported] }.uniq
                format_stalled_lead(waits, assets, ctx[:report][:productionBuildAdvised], ctx[:target])
              end

              def stalled_asset_labels(stalls)
                stalls.flat_map { |stall| stall[:assets] }.map { |req| Formatting.request_label(req) }.uniq
              end

              def format_stalled_lead(waits, assets, prod_advised, target)
                noun = assets.length == 1 ? 'subresource' : 'subresources'
                pronoun = assets.length == 1 ? 'it' : 'them'
                next_step = next_stall_measurement(prod_advised, target)
                "Every failure this run traced is a navigation the runner reported failing (#{waits.join(', ')}), " \
                  "and the document's own #{noun} #{assets.join(', ')} never got a response — the navigation was " \
                  "waiting on #{pronoun} when the test's budget ran out. That is the host or the network serving " \
                  "the asset, not the app's state or a selector: #{next_step}"
              end

              def next_stall_measurement(prod_advised, target)
                return production_stall_measurement if prod_advised

                fields = %w[time_starttransfer time_total].map { |field| "%{#{field}}" }.join(' ')
                "re-run the same tests once, unchanged, against #{target} before editing anything, " \
                  'and if the stall repeats measure that exact fetch (`curl -o /dev/null -w ' \
                  "'#{fields}' <url>`) before treating it as the app's.\n\n"
              end

              def production_stall_measurement
                "the run's own test note already names the next measurement — the same suite against " \
                  "a production build, because the dev server's page load is not the built app's — " \
                  'take that one step first, and come back to the app only if the same navigation ' \
                  "times out there with a stalled asset in the trace.\n\n"
              end

              def stale_route_lead(ctx)
                return '' unless every_stale_route?(ctx)

                'Every failure this run traced is the same shape: the failing action asked the API for nothing ' \
                  'and the page changed route, so the page is still showing the data it fetched for the route ' \
                  'before. Read how each page derives its query from the route — a param the route does not ' \
                  'define is always undefined, and a missing effect dependency on the route means the fetch ' \
                  "never re-runs — before touching the markup or the CSS.\n\n"
              end

              def every_stale_route?(ctx)
                ctx[:stale_rows].positive? && ctx[:stale_rows] == ctx[:traced].length &&
                  ctx[:failed_reqs].empty? && ctx[:stalls].none? && !ctx[:all_unattributed] && ctx[:transport].nil?
              end
            end

            include NavigationLeads
            extend NavigationLeads
          end

          # Builds the closing diagnostic summary paragraph and suffix notices for failure_trace_note.
          module NoteClosing
            RQ = Constants::RIGHT_QUOTE

            module_function

            def build_closing(ctx)
              main = ctx[:failed_reqs].empty? ? non_failed_closing(ctx) : failed_closing(ctx)
              "#{main}#{prefix_advice(ctx[:missing_prefix])}#{wrapped_data_advice(ctx[:traced])}"
            end

            def failed_closing(ctx)
              return '' if every_failure_lacks_prefix?(ctx[:failed_reqs], ctx[:missing_prefix])
              return '' if ctx[:failed_reqs].all? { |req| AuthAnalysis.logout_request?(req) }

              auth_advice = AuthAdvice.auth_refusal_advice(ctx[:traced], ctx[:report][:authEndpoints],
                                                           ctx[:report][:failures])
              return auth_advice if every_failure_auth?(ctx[:failed_reqs])

              'A click that changed nothing is usually one of these requests failing, not the selector: ' \
                'read the handler this route reaches in your own source, and stop `catch`-ing the request of a ' \
                "user action silently — log it.#{auth_advice}"
            end

            def every_failure_lacks_prefix?(failed_reqs, missing_prefix)
              return false if failed_reqs.empty?

              missing_keys = missing_prefix.to_set { |req| "#{req[:method]} #{req[:path]}" }
              failed_reqs.all? do |req|
                path = Requests.same_origin_path(req)
                !path.nil? && missing_keys.include?("#{req[:method]} #{path}")
              end
            end

            def every_failure_auth?(failed_reqs)
              refusals = failed_reqs.select do |req|
                !Requests.same_origin_path(req).nil? && [401, 403].include?(req[:status]) &&
                  !AuthAnalysis.logout_request?(req)
              end
              refusals.length == failed_reqs.length
            end

            def non_failed_closing(ctx)
              return stalled_closing(ctx[:report][:productionBuildAdvised]) if ctx[:stalls].any?
              return unattributed_closing if ctx[:all_unattributed]
              return stale_route_closing if NoteLeads.every_stale_route?(ctx)

              fallback_non_failed_closing(ctx)
            end

            def fallback_non_failed_closing(ctx)
              hidden = Diagnostics.hidden_box_note(ctx[:traced])
              return hidden if hidden
              return silent_closing(ctx) if ctx[:silent_api].length >= 2 || ctx[:silent_navs].positive?

              count_note = Diagnostics.count_mismatch_note(ctx[:traced])
              return count_note if count_note
              return pending_closing if any_pending_requests?(ctx[:traced])

              default_answered_closing
            end

            # Closing summaries for traces without an HTTP refusal.
            module NonFailedClosings
              def stalled_closing(prod_advised)
                return production_stall_closing if prod_advised

                'No listed request failed — none got a 4xx/5xx or a network error — but the document did not ' \
                  'finish loading because its own subresource never answered. Do not read this as a page-state ' \
                  'bug: re-run these tests against the same URL first, and change the app only if the same ' \
                  'navigation times out again with no stalled asset in the trace.'
              end

              def production_stall_closing
                'No listed request failed — none got a 4xx/5xx or a network error — but a navigation the runner ' \
                  'reported failing was still waiting on a document subresource that never answered. Do not read ' \
                  "this as a page-state bug, and do not re-run the same tests unchanged: the run#{RQ}s own test " \
                  'note names the production build as the next measurement — take that one step first, and change ' \
                  'the app only if the same navigation times out there with no stalled asset in the trace.'
              end

              def unattributed_closing
                'No listed request failed — none got a 4xx/5xx or a network error. The trace held more than one ' \
                  'browser context and nothing ties a page to the failing assertion, so no action or URL is ' \
                  "attributed here: read the requests above together with the runner#{RQ}s own failure text to " \
                  "tell which page the test asserted on, and read that page#{RQ}s state, not the selector."
              end

              def stale_route_closing
                'No listed request failed — none got a 4xx/5xx or a network error — and the failing action sent ' \
                  'no request at all, so there is no response to read. The page changed route and fetched nothing, ' \
                  "which is why it still shows the previous route#{RQ}s data: fix how the page reads the route, " \
                  'not the selector.'
              end

              def silent_closing(ctx)
                reading = SignalDetectors.server_silent_reading(ctx[:silent_api], ctx[:silent_navs], false)
                "No listed request failed — none got a 4xx/5xx or a network error — but #{reading} " \
                  "Re-run only these tests against #{ctx[:target]} (`--last-failed`) or inspect the app's " \
                  'runtime log for the same window to distinguish the cause.'
              end

              def any_pending_requests?(traced)
                traced.any? do |item|
                  (Array(item[:requests]) + Array(item.dig(:lastAction, :requests))).any? do |r|
                    Requests.unanswered_request?(r)
                  end
                end
              end

              def pending_closing
                'No listed request failed with a 4xx/5xx or a network error, but some requests have no recorded ' \
                  'response. This does not establish whether the server stalled or the browser cancelled the ' \
                  'request. Read the pending paths alongside the failed action and its timeout.'
              end

              def default_answered_closing
                'No listed request failed with a 4xx/5xx or a network error. That does not establish that its ' \
                  "response body or the page state was correct. Read what the test's last action sent (the first " \
                  'line of each row) and what the page did next: a request that answered (2xx included) while the ' \
                  'page still did not show the state the assertion waited on is the fact to read — its status and ' \
                  'response body, not the selector. If the request is not the one the test meant — an unfollow ' \
                  'sent where the test clicked follow — the state the action read was stale before it.'
              end
            end

            include NonFailedClosings
            extend NonFailedClosings

            def prefix_advice(missing_prefix)
              return '' if missing_prefix.empty?

              " #{missing_prefix.first(2).map { |req| OriginAndPrefix.missing_api_prefix_sentence(req) }.join(' ')}"
            end

            def wrapped_data_advice(traced)
              wrapped = traced.any? do |item|
                Array(item[:requests]).any? { |req| req[:sent] && Requests.wrapped_in_data?(req[:sent]) }
              end
              return '' unless wrapped

              " The API received a body wrapped in `data`: app-http#{RQ}s `post(url, data, config)` / " \
                '`put(url, data, config)` / `patch(url, data, config)` take the body as their SECOND ' \
                "argument — `post('/users', { user })`, not `post('/users', { data: { user } })`."
            end
          end
        end
      end
    end
  end
end
