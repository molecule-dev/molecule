# frozen_string_literal: true

require 'uri'
require_relative '../../analysis/support'
require_relative 'constants'
require_relative 'requests'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Credential-exchange classification, sign-in evidence, and 401/403 refusal sentences.
          module AuthAnalysis
            CREDENTIAL_EXCHANGE_PATH = %r{
              (?:\A|/)(?:login|log-in|signin|sign-in|register|signup|sign-up|token)(?:/|\z)
            }ix
            CREDENTIAL_FIELD = /"(?:password|credentials|grant_type|refresh_token)"\s*:/i
            CREDENTIAL_IDENTITY = /"(?:email|username)"\s*:/i
            NON_PASSWORD_GRANT = /"(?:credentials|grant_type|refresh_token)"\s*:/i
            LOGOUT_PATH_RE = %r{/(?:users/)?logout\z}i
            NAV_ACTION_RE = /\.(?:goto|reload|goBack|goForward)\z/
            RQ = Constants::RIGHT_QUOTE

            module_function

            def credential_exchange_path?(path, auth_endpoints = [])
              clean = path.to_s.split(/[?#]/, 2).first.to_s.sub(%r{/+\z}, '')
              return false if clean.empty?
              return true if matches_auth_endpoint?(clean, auth_endpoints)

              CREDENTIAL_EXCHANGE_PATH.match?(clean)
            end

            def matches_auth_endpoint?(clean, auth_endpoints)
              Array(auth_endpoints).any? do |endpoint|
                named = "/#{endpoint.to_s.sub(%r{\A/+}, '').sub(%r{/+\z}, '')}"
                named.length > 1 && (clean == named || clean.end_with?(named))
              end
            end

            def credential_exchange?(request, auth_endpoints)
              return false unless Analysis::Support.fetch_key(request, :method) == 'POST'

              path = Requests.same_origin_path(request)
              return false if path.nil?
              return true if credential_exchange_path?(path, auth_endpoints)

              credential_exchange_body?(Analysis::Support.fetch_key(request, :sent))
            end

            def credential_exchange_body?(sent)
              return false unless sent.is_a?(String) && !sent.empty?

              text = sent[0, Constants::MAX_TRACED_BODY_CHARS]
              return false unless CREDENTIAL_FIELD.match?(text)

              CREDENTIAL_IDENTITY.match?(text) || NON_PASSWORD_GRANT.match?(text)
            end

            def logout_request?(request)
              return false unless Analysis::Support.fetch_key(request, :method) == 'POST'

              LOGOUT_PATH_RE.match?(Requests.request_path(request))
            end

            def logout_ignored_sentence(request, page_url)
              where = page_url.nil? ? 'The page' : "`#{page_url}`"
              "The #{request[:status]} on `#{Formatting.request_label(request)}` is ignored by the auth client " \
                "#{Constants::EM_DASH} `logout()` catches that call and clears the session in `finally` " \
                '(`@molecule/app-auth`), so the request is not what broke the test and the API is not the fix; ' \
                "do not add or change a logout route. #{where} stayed on the same URL: the page has to navigate " \
                "itself after `logout()` (call `navigate('/')`, or the route the suite waits for) in the handler " \
                'that signs out.'
            end

            def sign_in_evidence_for(item, request, auth_endpoints)
              candidates = Array(item.dig(:lastAction, :requests)) + Array(item[:requests])
              candidates.each do |cand|
                evidence = check_sign_in_candidate(cand, request, auth_endpoints)
                return evidence if evidence
              end
              nil
            end

            def check_sign_in_candidate(cand, request, auth_endpoints)
              return nil if same_request_record?(cand, request) || different_context?(cand, request)

              if cand[:startedAt].is_a?(Numeric) && request[:startedAt].is_a?(Numeric)
                return nil if cand[:startedAt] >= request[:startedAt]

                return classify_sign_in_candidate(cand, auth_endpoints, true)
              end
              classify_sign_in_candidate(cand, auth_endpoints, false)
            end

            def same_request_record?(left, right)
              left[:method] == right[:method] && left[:path] == right[:path] &&
                left[:status] == right[:status] && left[:startedAt] == right[:startedAt]
            end

            def different_context?(cand, request)
              !request[:context].nil? && !cand[:context].nil? && cand[:context] != request[:context]
            end

            def classify_sign_in_candidate(cand, auth_endpoints, prior)
              return { request: cand, kind: 'authorization', prior: prior } if cand[:sentAuthorization] == true
              return nil unless cand[:status].to_i.between?(200, 299) && credential_exchange?(cand, auth_endpoints)

              { request: cand, kind: 'exchange', prior: prior }
            end

            def sign_in_evidence_line(evidence)
              req = evidence[:request]
              status = req[:status].to_i.positive? ? " #{Constants::ARROW} #{req[:status]}" : ''
              when_text = evidence[:prior] ? ' before this request' : ''
              if evidence[:kind] == 'exchange'
                "`#{Formatting.request_label(req)}#{status}` is a sign-in this browser context completed#{when_text}"
              else
                "the client attached an `Authorization` header to `#{Formatting.request_label(req)}` in this " \
                  "browser context#{when_text}"
              end
            end

            def route_guard_sentence(ctx)
              where, before, after, action = ctx.values_at(:where, :pageBefore, :pageAfter, :lastAction)
              return '' if after.nil? || action.nil? || !NAV_ACTION_RE.match?(action)

              lead = where.nil? ? " The test#{RQ}s last action" : " In `#{where}` the last action"
              "#{lead} was `#{action}` and the page #{page_movement(before,
                                                                    after)}. If the assertion waits for a redirect " \
                "(a `toHaveURL` after visiting a protected route), the missing step is that route#{RQ}s guard: " \
                'read where the page or router redirects a visitor with no stored session for that path, ' \
                'not the HTTP client.'
            end

            def page_movement(before, after)
              before && before != after ? "moved from #{before} to #{after}" : "stayed at #{after}"
            end
          end

          # Composes 401/403 refusal sentences, foreign-origin setup alerts, and missing API prefix alerts.
          module AuthAdvice
            ABSOLUTE_URL = %r{\A[a-z][a-z0-9+.-]*://}i
            HOST_PORT_RE = /\A[a-z0-9.-]+(?::\d+)?\z/i
            RQ = Constants::RIGHT_QUOTE

            module_function

            def auth_refusal_advice(items, auth_endpoints = [], failures = [])
              unbonded = items.any? do |item|
                Array(item[:console]).any? do |line|
                  line.include?('no client is bonded')
                end
              end
              sentences = collect_refusal_sentences(items, unbonded, auth_endpoints, failures)
              sentences.empty? ? '' : " #{sentences.join(' ')}"
            end

            def collect_refusal_sentences(items, unbonded, auth_endpoints, failures)
              sentences = []
              scan = { unbonded:, auth_endpoints:, failures:, seen: Set.new, sentences: }
              items.each do |item|
                scan_item_refusals(item, scan)
                break if sentences.length == 2
              end
              sentences
            end

            def scan_item_refusals(item, scan)
              unbonded, auth_endpoints, failures, seen, sentences = scan.values_at(
                :unbonded, :auth_endpoints, :failures, :seen, :sentences
              )
              Array(item[:requests]).each do |req|
                next unless eligible_refusal?(req)

                key, sign_in = refusal_shape(item, req, auth_endpoints)
                next unless seen.add?(key)

                sentences << auth_refusal_sentence(req, unbonded, auth_endpoints, refusal_ctx(item, failures, sign_in))
                break if sentences.length == 2
              end
            end

            def eligible_refusal?(req)
              [401,
               403].include?(req[:status]) && !Requests.same_origin_path(req).nil? && !AuthAnalysis.logout_request?(req)
            end

            def refusal_shape(item, req, auth_endpoints)
              exchange = AuthAnalysis.credential_exchange?(req, auth_endpoints)
              mode = refusal_mode(req, exchange)
              sign_in = unless exchange || req[:sentAuthorization] == true
                          AuthAnalysis.sign_in_evidence_for(item, req, auth_endpoints)
                        end
              verification = sign_in.nil? ? 'unverified' : "signed-in:#{sign_in[:kind]}"
              key = "#{req[:status]} #{mode} #{'cookie' if req[:sentCookie]} #{verification}"
              [key, sign_in]
            end

            def refusal_mode(req, exchange)
              return 'exchange' if exchange
              return req[:authorization] || 'header' if req[:sentAuthorization]

              'none'
            end

            def refusal_ctx(item, failures, sign_in)
              {
                where: item[:spec].nil? ? nil : Formatting.failure_where_of(item, failures),
                signIn: sign_in, pageBefore: item.dig(:lastAction, :pageBefore),
                pageAfter: item.dig(:lastAction, :pageAfter), lastAction: item.dig(:lastAction, :api)
              }
            end

            def auth_refusal_sentence(request, unbonded, auth_endpoints, ctx)
              return exchange_sentence(request) if AuthAnalysis.credential_exchange?(request, auth_endpoints)

              unbonded_text = unbonded ? unbonded_clause : ''
              return forbidden_sentence(request, ctx, unbonded_text) if request[:status] == 403

              unauthorized_sentence(request, ctx, unbonded_text)
            end

            # Describes HTTP refusals using the observed authentication state.
            module RefusalSentences
              def exchange_sentence(request)
                label = Formatting.request_label(request)
                "The browser sent `#{label}`#{redacted_reply(request)} and the API answered " \
                  "#{request[:status]} #{Constants::EM_DASH} " \
                  'this is a credential exchange (a login/registration/token endpoint), so the client is not ' \
                  'expected to attach a token: the credentials were rejected. Check that the account the test logs ' \
                  'in with was created on THIS app — the same database and origin this run drives; a user seeded ' \
                  "somewhere else is unknown here — and read the response body#{RQ}s `errors` (a login answers 401 " \
                  '`{"errors":{"credentials":["invalid"]}}` for a wrong email/password or a user that does not ' \
                  'exist here).'
              end

              def redacted_reply(request)
                return unless request[:got]

                body = Analysis::Support.redact_secrets(request[:got])
                " got #{Formatting.body_line(body, Constants::TRACE_NOTE_GOT_CHARS)}"
              end

              def unbonded_clause
                ' The page logged `no client is bonded` — something called `getClient()` from `@molecule/app-http` ' \
                  'before `setupHttpDefault()` ran and kept that fallback client; in `app/src/bonds/index.ts` call ' \
                  '`setupHttpDefault()` before `setupAuthDefault()`, and read the client per request instead of ' \
                  'capturing it at setup.'
              end

              def carried_clause(request)
                scheme = request[:authorization]
                scheme ? "with `Authorization: #{scheme} #{Constants::ELLIPSIS}`" : 'with an `Authorization` header'
              end

              def cookie_clause(request)
                return '' unless request[:sentCookie]

                ' The request did carry a `Cookie` header, so if this app signs in with a session cookie ' \
                  'that is the credential the server did not accept. '
              end

              def forbidden_sentence(request, ctx, unbonded_text)
                label = Formatting.request_label(request)
                if request[:sentAuthorization] == true
                  return "The browser sent `#{label}` #{carried_clause(request)} and the API answered 403 — " \
                         "the token was accepted but this user may not do it: read the route#{RQ}s role/permission " \
                         'check in your own source, and the account the session belongs to.'
                end
                where = ctx[:where].nil? ? '' : "In `#{ctx[:where]}`, "
                return signed_in_forbidden(where, label, ctx[:signIn], unbonded_text) if ctx[:signIn]

                unsigned_forbidden(where, label, ctx, unbonded_text)
              end

              def signed_in_forbidden(where, label, evidence, unbonded_text)
                "#{where}the browser sent `#{label}` with no `Authorization` header and this context had already " \
                  "signed in — #{AuthAnalysis.sign_in_evidence_line(evidence)} — so a token existed and this " \
                  "request did not carry it: check that the request goes through the app#{RQ}s HTTP client that " \
                  'the auth bond configures, and that the token is stored where the client reads it. If the ' \
                  "request did carry one, the route refuses this user: read the route#{RQ}s role/permission check " \
                  "in your own source.#{unbonded_text}"
              end

              def unsigned_forbidden(where, label, ctx, unbonded_text)
                "#{where}the browser sent `#{label}` and the API answered 403 — the request carried no " \
                  '`Authorization` header, so the route refused it without a viewer. If this test is signed out, ' \
                  "that refusal is expected: inspect the page's redirect/guard instead. Diagnose token attachment " \
                  'only if this same page/context had completed sign-in or held a restored session before this ' \
                  "request; otherwise read the route#{RQ}s role/permission check in your own source." \
                  "#{AuthAnalysis.route_guard_sentence(ctx)}#{unbonded_text}"
              end

              def unauthorized_sentence(request, ctx, unbonded_text)
                label = Formatting.request_label(request)
                return rejected_token_sentence(request, label) if request[:sentAuthorization] == true
                return signed_in_unauthorized(request, label, ctx, unbonded_text) if ctx[:signIn]

                "This request carried no `Authorization` header and the API answered #{request[:status]}. " \
                  "If this test is signed out, that refusal is expected: inspect the page's redirect/guard instead. " \
                  'Diagnose token attachment only if this same page/context had completed sign-in or held a ' \
                  "restored session before this request.#{AuthAnalysis.route_guard_sentence(ctx)}" \
                  "#{cookie_clause(request)}#{unbonded_text}"
              end

              def rejected_token_sentence(request, label)
                "The browser sent `#{label}` #{carried_clause(request)} and the API refused it: " \
                  "the token was sent and rejected — the scheme (the client#{RQ}s `authScheme`, e.g. " \
                  "`Token` vs `Bearer`) or the token#{RQ}s issuer differs from what the server verifies; " \
                  'read the verify middleware this route reaches.'
              end

              def signed_in_unauthorized(request, label, ctx, unbonded_text)
                where = ctx[:where].nil? ? '' : "In `#{ctx[:where]}`, "
                "#{where}the browser sent `#{label}` with no `Authorization` header, and this context had already " \
                  "signed in — #{AuthAnalysis.sign_in_evidence_line(ctx[:signIn])} — so the token exists and this " \
                  'request did not carry it. In the HTTP bond, register ' \
                  '`setAuthTokenSource(() => <your existing synchronous in-memory token getter>)` before requests ' \
                  'run, and update that same source on sign-in, session restore and sign-out. Do not initialize a ' \
                  'second auth client to obtain another token: the getter must return the real token synchronously ' \
                  '(`null` when signed out), with the stored session restored before protected requests.' \
                  "#{cookie_clause(request)}#{unbonded_text}"
              end
            end

            include RefusalSentences
            extend RefusalSentences
          end

          # API prefix derivation, foreign-origin setup detection, and missing-prefix 404 detection.
          module OriginAndPrefix
            RQ = Constants::RIGHT_QUOTE

            module_function

            def traced_api_prefixes(items)
              paths = items.flat_map do |item|
                Array(item[:requests]).filter_map { |req| Requests.same_origin_path(req) }
              end
              prefixes = Set.new
              paths.each { |longer| collect_matching_prefixes(longer, paths, prefixes) }
              prefixes.to_a.sort
            end

            def collect_matching_prefixes(longer, paths, prefixes)
              paths.each do |shorter|
                next if longer == shorter || shorter.length < 2 || !longer.end_with?(shorter)

                prefix = longer[0...(longer.length - shorter.length)]
                prefixes << prefix if %r{\A/[^/]+\z}.match?(prefix)
              end
            end

            def known_api_prefixes(items, api_prefixes)
              (Array(api_prefixes) + traced_api_prefixes(items))
                .map { |prefix| "/#{prefix.to_s.sub(%r{\A/+}, '').sub(%r{/+\z}, '')}" }
                .reject { |prefix| prefix == '/' }.uniq
            end

            def foreign_origin_api_requests(items, api_prefixes)
              prefixes = known_api_prefixes(items, api_prefixes)
              return [] if prefixes.empty?

              out = []
              seen = Set.new
              items.each { |item| scan_foreign_item(item, prefixes, seen, out) }
              out
            end

            def scan_foreign_item(item, prefixes, seen, out)
              Array(item[:requests]).each do |req|
                found = classify_foreign_request(req, prefixes)
                next if found.nil? || !seen.add?("#{found[:origin]}#{found[:prefix]}")

                out << found
              end
            end

            def classify_foreign_request(req, prefixes)
              raw = req[:path].to_s
              return nil unless AuthAdvice::ABSOLUTE_URL.match?(raw)

              uri = URI.parse(raw)
              origin = url_origin(uri)
              prefix = prefixes.find { |one| uri.path == one || uri.path.start_with?("#{one}/") }
              origin && prefix ? { origin: origin, prefix: prefix, request: req } : nil
            rescue URI::InvalidURIError
              nil
            end

            def url_origin(uri)
              return nil if uri.scheme.nil? || uri.host.nil?

              port = uri.port && uri.port != uri.default_port ? ":#{uri.port}" : ''
              "#{uri.scheme.downcase}://#{uri.host.downcase}#{port}"
            end

            def app_origin_of_target(target)
              text = target.to_s.strip
              return url_origin(URI.parse(text)) if AuthAdvice::ABSOLUTE_URL.match?(text)
              return url_origin(URI.parse("https://#{text}")) if AuthAdvice::HOST_PORT_RE.match?(text)

              nil
            rescue URI::InvalidURIError
              nil
            end

            def foreign_origin_sentence(found, target)
              app_origin = app_origin_of_target(target)
              where = app_origin || "this app#{RQ}s origin"
              api_base = "#{app_origin || "<this app#{RQ}s origin>"}#{found[:prefix]}"
              "The suite#{RQ}s setup ran against #{found[:origin]}, not this app " \
                "(`#{Formatting.request_label(found[:request])}`) — its set-up/API traffic went to another origin " \
                "while this app serves its own API at `#{found[:prefix]}` on #{where}. Set `API_BASE=#{api_base}` " \
                "on the run — the supplied suite reads it (verify the variable name in the suite#{RQ}s own helpers " \
                "before writing it) — so the rows it creates are in the database this app reads.\n\n"
            end

            def missing_api_prefix_requests(items, api_prefixes)
              known = known_api_prefixes(items, api_prefixes)
              return [] if known.empty?

              out = []
              seen = Set.new
              items.each { |item| scan_missing_prefix_item(item, known, seen, out) }
              out
            end

            def scan_missing_prefix_item(item, known, seen, out)
              Array(item[:requests]).each do |req|
                path = request_without_prefix(req, known)
                method = req[:method]
                next if path.nil? || !seen.add?("#{method} #{path}")

                out << { method:, path:, prefix: known.first.to_s }
              end
            end

            def request_without_prefix(req, known)
              return unless req[:status] == 404 && req[:type] != 'document' && Requests.failed_request?(req)

              path = Requests.same_origin_path(req)
              path unless path.nil? || matches_api_prefix?(path, known)
            end

            def matches_api_prefix?(path, prefixes)
              prefixes.any? { |prefix| path == prefix || path.start_with?("#{prefix}/") }
            end

            def missing_api_prefix_sentence(request)
              "`#{request[:method]} #{request[:path]}` #{Constants::ARROW} 404: this request went to " \
                "`#{request[:path]}` without the `#{request[:prefix]}` prefix — the HTTP client's base URL " \
                'is not set: is `setupProviders()` (which runs the HTTP bond setup) called in `main.tsx`?'
            end
          end
        end
      end
    end
  end
end
