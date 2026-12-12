# frozen_string_literal: true

require 'json'
require_relative '../../analysis/command_position'
require_relative '../../analysis/suite_overlap'
require_relative '../../analysis/support'
require_relative 'constants'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Static Playwright config trace-mode detection and diagnosis-trace CLI rewriting.
          module ConfigRewrite
            RECORDING_TRACE_MODES = %w[on retain-on-failure].freeze
            RETRY_TRACE_MODES = %w[on-first-retry on-all-retries].freeze
            TRACE_SETTING_RE = /
              trace:\s*(?:\{[^{}]*?mode:\s*)?['"]?(on-first-retry|on-all-retries|retain-on-failure|on|off)(?![\w-])
            /x
            PW_VALUE_FLAGS_RE = /\A(?:
              --config|-c|--grep|-g|--grep-invert|-G|--reporter|--project|--output|--timeout|--repeat-each|
              --browser|--trace|--retries|--workers|--global-timeout|--max-failures|--update-source-method
            )\z/x
            PW_TEST_RE = /\Aplaywright\s+test\b/

            module_function

            def suite_records_traces?(config_text)
              settings = trace_settings(config_text.to_s)
              !settings.empty? && settings.all? { |match| RECORDING_TRACE_MODES.include?(match[1].to_s) }
            end

            def trace_settings(text)
              code = Analysis::Support.code_with_module_specifiers(text)
              text.enum_for(:scan, TRACE_SETTING_RE).filter_map do
                md = Regexp.last_match
                md if code[md.begin(0), 6] == 'trace:'
              end
            end

            def suite_traces_on_retry(config_text)
              match = trace_settings(config_text.to_s).find { |md| RETRY_TRACE_MODES.include?(md[1].to_s) }
              match ? match[1] : nil
            end

            def names_no_retries?(command)
              playwright_option(Analysis::Support.logical_command_text(command), '--retries') == '0'
            end

            def names_trace_mode?(command)
              !playwright_option(command, '--trace').nil?
            end

            def playwright_option(command, name)
              entry = Analysis::CommandPosition.located_command_segments(command).find do |loc|
                loc.dig(:segment, :program) == 'playwright' && loc.dig(:segment, :args, 0) == 'test'
              end
              scan_option_value(Array(entry&.dig(:segment, :args)), name)
            end

            def scan_option_value(args, name)
              value = nil
              idx = 1
              while idx < args.length
                word = unquote(args[idx])
                break if word == '--'

                value, idx = step_playwright_opt(args, idx, word, name, value)
              end
              value
            end

            def step_playwright_opt(args, idx, word, name, value)
              return [unquote(args[idx + 1].to_s), idx + 2] if word == name
              return [unquote(word.delete_prefix("#{name}=")), idx + 1] if word.start_with?("#{name}=")
              return [value, idx + 2] if PW_VALUE_FLAGS_RE.match?(word)

              [value, idx + 1]
            end

            def playwright_option_offset(command)
              Analysis::CommandPosition.located_command_segments(command).each do |located|
                seg = located[:segment]
                next if seg.nil? || located[:programOffset].nil? || !PW_TEST_RE.match?(seg[:text])

                return Analysis::CommandPosition.statement_argument_end(command, located[:start], located[:end])
              end
              nil
            end

            def diagnosis_trace_command(args)
              command = Analysis::Support.fetch_key(args, :command).to_s
              unchanged = { command: command, change: nil }
              return unchanged if skip_trace_rewrite?(command, args)

              config = ConfigLoader.read_run_config(command, args)
              return unchanged if suite_records_traces?(config)

              pos = playwright_option_offset(command)
              return unchanged if pos.nil?

              build_trace_rewrite(command, pos, config)
            end

            def skip_trace_rewrite?(command, args)
              return true if names_trace_mode?(command) || !Analysis::Support.playwright_run_command?(command)

              target = Analysis::SuiteOverlap.playwright_command_target(command)
              return true if target != 'local' && !names_no_retries?(command)

              approved = Array(Analysis::Support.fetch_key(args, :approvedExclusions))
              target == 'local' && !Analysis::SuiteOverlap.diagnosis_run?(command, { approvedExclusions: approved })
            end

            def build_trace_rewrite(command, pos, config)
              reason = trace_rewrite_reason(config)
              {
                command: "#{command[0...pos]} #{Constants::DIAGNOSIS_TRACE_FLAG}#{command[pos..]}",
                change: "Added `#{Constants::DIAGNOSIS_TRACE_FLAG}`: #{reason}, and a failing test's own " \
                        'network log is what the platform reads the cause from. It keeps a trace only for a ' \
                        'test that fails; the recording still runs for every action of every test and slows ' \
                        'each one, so measure a timing budget once with `--trace=off` before changing the app.'
              }
            end

            def trace_rewrite_reason(config)
              retry_trace = suite_traces_on_retry(config)
              if retry_trace
                return "the suite records traces only on a retry (`#{retry_trace}`), and this run allows none"
              end

              unset = ' (it sets none)' unless /trace:/.match?(config)
              "the suite's config records no trace for a failure#{unset}"
            end

            def unquote(str)
              str.to_s.sub(/\A(['"])(.*)\1\z/m, '\2')
            end
          end

          # Bounded static reader for Playwright configs and their two-level relative imports.
          module ConfigLoader
            CONFIG_NAMES = %w[
              playwright.config.ts playwright.config.js playwright.config.mts
              playwright.config.mjs playwright.config.cts playwright.config.cjs
            ].freeze
            EXT_REPLACEMENTS = {
              '.js' => %w[.jsx .ts .tsx].freeze, '.jsx' => %w[.tsx].freeze,
              '.cjs' => %w[.cts].freeze, '.mjs' => %w[.mts].freeze,
              '' => %w[.js .ts .jsx .tsx .cjs .mjs .cts .mts].freeze
            }.freeze
            REL_IMPORT_RE = %r{
              \b(?:import|export)\s+(?!type\b)[^;'"`]*?\bfrom\s*['"](\.\.?/[^'"\n]+)['"]|
              \b(?:require|import)\s*\(\s*['"](\.\.?/[^'"\n]+)['"]\s*\)|
              \bimport\s*['"](\.\.?/[^'"\n]+)['"]
            }x
            ES_IMPORT_RE = /\b(import|export)\s+(?!type\b)([^;'"`]*?)\s+from\s*(['"])([^'"\n]+)\3/
            REQ_BIND_RE = /
              \b(?:const|let|var)\s+([\w$]+)\s*=\s*\(?\s*(?:await\s+)?(?:require|import)\s*\(\s*(['"])([^'"\n]+)\2
            /x
            CONFIG_READS = 6
            IMPORT_READS = 6

            module_function

            def read_run_config(command, args)
              cwd = Analysis::Support.fetch_key(args, :cwd)
              base = Analysis::SuiteOverlap.suite_run_directory(command, cwd)
              return '' if base.nil?

              reader = build_reader_state(args)
              found = load_entry_config(command, base, reader)
              return '' if found.nil?

              imports = load_import_graph(found, reader)
              effective_config_text(found, imports)
            end

            def build_reader_state(args)
              {
                read_file: reader_callback(args, :readFile, :read_file),
                read_dir: reader_callback(args, :readDir, :read_dir),
                dirs: {}, seen: Set.new, config_reads: 0, import_reads: 0
              }
            end

            def reader_callback(args, camel, snake)
              Analysis::Support.fetch_key(args, camel) || Analysis::Support.fetch_key(args, snake)
            end

            # Resolves the config file and bounds all reads for a single analysis.
            module ConfigFiles
              def load_entry_config(command, base, reader)
                explicit = extract_explicit_config(command)
                cfg_path = explicit ? under(base, explicit) : base
                config_candidates(cfg_path, explicit, reader).each do |cand|
                  file = read_cached(cand, false, reader)
                  return file if file
                end
                nil
              end

              def config_candidates(path, explicit, reader)
                return [path] unless explicit.nil? || path == '/' || dir_entry?(path, reader)

                filter_existing(CONFIG_NAMES.map { |name| under(path, name) }, reader)
              end

              def extract_explicit_config(command)
                entry = Analysis::CommandPosition.located_command_segments(command).find do |loc|
                  loc.dig(:segment, :program) == 'playwright' && loc.dig(:segment, :args, 0) == 'test'
                end
                scan_config_flag(Array(entry&.dig(:segment, :args)))
              end

              def scan_config_flag(args)
                explicit = nil
                idx = 1
                while idx < args.length
                  arg = ConfigRewrite.unquote(args[idx])
                  break if arg == '--'

                  explicit, idx = step_config_flag(args, idx, arg, explicit)
                end
                explicit
              end

              def step_config_flag(args, idx, arg, explicit)
                return [ConfigRewrite.unquote(args[idx + 1].to_s), idx + 2] if %w[--config -c].include?(arg)
                return [ConfigRewrite.unquote(arg.delete_prefix('--config=')), idx + 1] if arg.start_with?('--config=')
                return [ConfigRewrite.unquote(arg[2..]), idx + 1] if /\A-c.+/.match?(arg)

                [explicit, idx + 1]
              end

              def list_dir(path, reader)
                return reader[:dirs][path] if reader[:dirs].key?(path)
                return nil if reader[:dirs].size >= 6

                reader[:dirs][path] = reader[:read_dir]&.call(path)
              rescue StandardError
                reader[:dirs][path] = nil
              end

              def dir_entry?(path, reader)
                entries = list_dir(directory_of(path), reader)
                return false if entries.nil?

                name = path.split('/').last
                entries.any? { |e| Analysis::Support.fetch_key(e, :type) == 'directory' && Analysis::Support.fetch_key(e, :name) == name }
              end

              def filter_existing(names, reader)
                entries = list_dir(directory_of(names.first), reader)
                return names if entries.nil?

                names.select do |path|
                  base = path.split('/').last
                  entries.any? { |e| Analysis::Support.fetch_key(e, :type) == 'file' && Analysis::Support.fetch_key(e, :name) == base }
                end
              end

              def read_cached(path, imported, reader)
                norm = normalized_path(path)
                counter, limit = imported ? [:import_reads, IMPORT_READS] : [:config_reads, CONFIG_READS]
                return nil if reader[counter] >= limit || !reader[:seen].add?(norm)

                reader[counter] += 1
                text = reader[:read_file].call(norm)
                text && !text.empty? ? { path: norm, text: text } : nil
              rescue StandardError
                nil
              end
            end

            include ConfigFiles
            extend ConfigFiles

            # Follows local imports to collect settings used by the entry config.
            module ConfigImports
              def load_import_graph(found, reader)
                imports = {}
                level = [found]
                2.times do
                  break if level.empty?

                  level = expand_import_level(level, imports, reader)
                end
                imports
              end

              def expand_import_level(level, imports, reader)
                next_level = []
                level.each do |file|
                  relative_imports(file[:text]).each do |specifier|
                    imported = resolve_module(under(directory_of(file[:path]), specifier), reader, 0)
                    next unless imported

                    (imports[file[:path]] ||= []) << imported if uses_imported_settings?(file[:text], specifier)
                    next_level << imported
                  end
                end
                next_level
              end

              def resolve_module(target, reader, depth)
                direct = read_first_module(target, reader)
                return direct if direct

                entries = reader[:read_dir] ? list_dir(target, reader) : nil
                return nil if entries.nil? || depth > 1

                pkg_file = resolve_package_main(target, entries, reader, depth)
                pkg_file || read_first_module(under(target, 'index'), reader)
              end

              def read_first_module(target, reader)
                filter_existing(module_names(target), reader).each do |name|
                  file = read_cached(name, true, reader)
                  return file if file
                end
                nil
              end

              def resolve_package_main(target, entries, reader, depth)
                has_pkg = entries.any? { |e| Analysis::Support.fetch_key(e, :name) == 'package.json' && Analysis::Support.fetch_key(e, :type) == 'file' }
                return nil unless has_pkg

                meta = read_cached(under(target, 'package.json'), true, reader)
                main = parse_package_main(meta)
                return nil unless main && under(target, main) != target

                resolve_module(under(target, main), reader, depth + 1)
              end

              def parse_package_main(meta)
                return nil unless meta

                main = JSON.parse(meta[:text])['main']
                main.is_a?(String) && !main.empty? ? main : nil
              rescue JSON::ParserError
                nil
              end

              def effective_config_text(file, imports)
                return file[:text] unless ConfigRewrite.trace_settings(file[:text]).empty?

                children = Array(imports[file[:path]]).map { |child| effective_config_text(child, imports) }
                ([file[:text]] + children).join("\n")
              end

              def relative_imports(text)
                code = Analysis::Support.code_with_module_specifiers(text)
                out = []
                code.scan(REL_IMPORT_RE).each do |match|
                  spec = match[0] || match[1] || match[2]
                  out << spec if spec && !out.include?(spec)
                end
                out
              end

              def uses_imported_settings?(text, specifier)
                code = Analysis::Support.code_with_module_specifiers(text)
                bindings = []
                code.scan(ES_IMPORT_RE).each do |kind, clause, _q, spec|
                  next unless spec == specifier
                  return true if kind == 'export'

                  bindings.concat(clause.scan(/[\w$]+/))
                end
                code.scan(REQ_BIND_RE).each { |name, _q, spec| bindings << name if spec == specifier }
                bindings.any? { |name| spread_or_export_binding?(code, name) }
              end

              def spread_or_export_binding?(code, name)
                escaped = name.gsub('$', '\\$')
                /
                  (?:\.\.\.\s*|export\s+default\s+(?:defineConfig\s*\(\s*)?|module\.exports\s*=\s*)#{escaped}\b
                /x.match?(code)
              end

              def module_names(target)
                ext = /\.[cm]?[jt]sx?\z/.match(target)&.[](0) || ''
                stem = ext.empty? ? target : target[0...-ext.length]
                [target] + EXT_REPLACEMENTS.fetch(ext, []).map { |suffix| "#{stem}#{suffix}" }
              end
            end

            include ConfigImports
            extend ConfigImports

            def directory_of(path)
              pos = path.rindex('/')
              pos.nil? || pos <= 0 ? '/' : path[0...pos]
            end

            def normalized_path(path)
              out = []
              path.split('/').each do |part|
                next if part.empty? || part == '.'

                part == '..' ? out.pop : out << part
              end
              "/#{out.join('/')}"
            end

            def under(base, path)
              normalized_path(path.start_with?('/') ? path : "#{base}/#{path}")
            end
          end
        end
      end
    end
  end
end
