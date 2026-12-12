# frozen_string_literal: true

require 'json'
require_relative '../core/part2_bridge'
require_relative '../core/utilities_constants'
require_relative '../core/utilities_paths'
require_relative '../core/utilities_redaction'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Package-install write guards, dist-read notes, batch error formatting, and catalog listing bounds.
        module PackageGuards
          SEARCH_TIMEOUT_MS = 10_000
          INCLUDE_GLOB_ERROR = 'Invalid include glob pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ), ' \
                               "#{UtilitiesConstants::BRACE_GLOB_HINT}".freeze
          FIND_PATTERN_ERROR = 'Invalid pattern. Allowed: alphanumeric and @ * ? . _ - / [ ] ( ) ' \
                               '(brackets/parens support Next.js route dirs like [id] or (group)), ' \
                               "#{UtilitiesConstants::BRACE_GLOB_HINT}".freeze
          MAX_REPORTED_REPLACEMENT_FAILURES = 5
          SANDBOX_STARTING_BACKOFF_MS = [300, 800, 1_500].freeze
          OUTSIDE_WORKSPACE_ERROR = 'Access denied: path resolves outside the project workspace'
          LIST_FILES_HEAD_ENTRIES = 20
          MOLECULE_CATALOG_POINTER = 'use find_package(query) to search the @molecule catalog by what you need, ' \
                                     'and read_molecule_doc(name) for one package'

          class << self
            def find_args_for_patterns(patterns)
              join_find_args(patterns.map { |pat| UtilitiesGlobs.find_pattern_args(pat) })
            end

            def join_find_args(args)
              args.length == 1 ? args[0] : "\\( #{args.join(' -o ')} \\)"
            end

            def molecule_dist_read_note(path)
              pkg = %r{node_modules/@molecule/([a-z0-9-]+)/dist/}.match(path.to_s)&.[](1)
              return nil unless pkg

              tail = if path.end_with?('.d.ts')
                       ' The declarations above are generated from it.'
                     else
                       ' For one signature, read the matching .d.ts file.'
                     end
              "This is @molecule/#{pkg}'s compiled dist, not its API: read_molecule_doc(\"@molecule/#{pkg}\") " \
                "returns its README.md — the functions, options and bond wiring — in one call.#{tail}"
            end

            def node_modules_parts(path)
              at = %r{(?:\A|/)node_modules(?:/|\z)}.match(path.to_s)
              return nil unless at

              head = path[0...at.begin(0)]
              sep = head.empty? || head.end_with?('/') ? '' : '/'
              entry = "#{head}#{sep}node_modules"
              named = %r{node_modules/((?:@[^/]+/)?[^/]+)(?:/|\z)}.match(path[at.begin(0)..])
              { entry:, name: named&.[](1) }
            end

            def shell_installed_package_probe(run_fn = nil, &block)
              runner = run_fn || block
              proc do |path|
                probe_installed_package(runner, path)
              end
            end

            def installed_package_write_refusal(path, probe = nil)
              parts = node_modules_parts(path)
              return nil unless parts
              return nil if %r{(?:\A|/)\.mol-scratch(?:/|\z)}.match?(path)

              facts = safe_probe_facts(probe, path)
              return nil if unprotected_node_modules?(parts[:name], facts)

              format_package_write_refusal(path, parts[:entry], parts[:name])
            end

            def batch_failure_error(path, total, failures)
              return failures[0][:message] if total == 1 && failures.length == 1

              shown = failures.first(MAX_REPORTED_REPLACEMENT_FAILURES)
              omitted = failures.length - shown.length
              blocks = shown.map { |f| format_replacement_failure(f, total) }
              tail = omitted_failures_note(omitted)
              "edit_file (#{path}): nothing was written — #{failures.length} of the #{total} replacements do not " \
                "match the file, and the batch is all-or-nothing, so re-send it with every one of these fixed.\n\n" \
                "#{blocks.join("\n\n")}#{tail}"
            end

            def sandbox_still_starting?(error)
              name = extract_error_field(error, :name)
              message = extract_error_field(error, :message)
              return true if /\ASandboxNotFound(?:Error)?\z/i.match?(name)

              /not (?:found|running)|notfound|not attached|still starting/i.match?("#{name} #{message}")
            end
          end

          # Bounds directory listings and directs package searches to their catalogs.
          module CatalogListing
            def package_catalog(path)
              return 'molecule' if %r{(?:\A|/)node_modules/@molecule\z}.match?(path.to_s)
              return 'packages' if %r{(?:\A|/)node_modules\z}.match?(path.to_s)

              nil
            end

            def list_files_result(path, entries)
              normalized = entries.map do |entry|
                { name: Support.lookup(entry, :name), type: Support.lookup(entry, :type) }
              end
              listing = { path:, entries: normalized }
              catalog = package_catalog(path)
              return listing if catalog.nil? && JSON.generate(listing).length <= UtilitiesConstants::TOOL_RESULT_CHARS

              head = normalized.first(LIST_FILES_HEAD_ENTRIES)
              { path:, count: normalized.length, entries: head,
                note: catalog_listing_note(catalog, normalized.length, head.length) }
            end

            private

            def catalog_listing_note(catalog, total, shown)
              cut = "; this listing is cut to #{shown}" if shown < total
              case catalog
              when 'molecule'
                "#{total} @molecule packages are installed here#{cut && "#{cut} names"}. #{MOLECULE_CATALOG_POINTER}."
              when 'packages'
                "This node_modules holds #{total} entries#{cut && "#{cut} names"}. #{MOLECULE_CATALOG_POINTER}."
              else
                "This directory holds #{total} entries#{cut}. " \
                'Narrow it with find_files (by path pattern) or search_files (by content), or list a subdirectory.'
              end
            end
          end

          extend CatalogListing

          class << self
            private

            def omitted_failures_note(omitted)
              return '' unless omitted.positive?

              "\n\n(#{omitted} more replacement#{'s' unless omitted == 1} also failed and are not shown.)"
            end
          end

          # Installation probes and explanations for guarded package writes.
          module InstalledPackageChecks
            private

            def probe_installed_package(runner, path)
              parts = node_modules_parts(path)
              return { symlink: false, installed: false } unless parts

              cmd = build_package_probe_cmd(parts[:entry], parts[:name])
              res = runner.call(cmd)
              out = Support.lookup(res, :stdout).to_s
              { symlink: out.include?('symlink'), installed: out.include?('installed') }
            end

            def build_package_probe_cmd(entry, name)
              scope_only = !name.nil? && %r{\A@[^/]+\z}.match?(name)
              install = if !name.nil? && !scope_only
                          "if [ -e #{UtilitiesRedaction.shell_quote("#{entry}/#{name}/package.json")} ]; " \
                            'then echo installed; fi'
                        else
                          dir = name.nil? ? entry : "#{entry}/#{name}"
                          "if find #{UtilitiesRedaction.shell_quote(dir)} -maxdepth 3 -name package.json " \
                            '-print -quit 2>/dev/null | grep -q .; then echo installed; fi'
                        end
              "if [ -L #{UtilitiesRedaction.shell_quote(entry)} ]; then echo symlink; fi; #{install}"
            end

            def safe_probe_facts(probe, path)
              return nil unless probe.respond_to?(:call)

              probe.call(path)
            rescue StandardError
              nil
            end

            def unprotected_node_modules?(name, facts)
              installed = Support.lookup(facts, :installed)
              return true unless installed.nil? || installed == true

              name.nil? && Support.lookup(facts, :symlink) == true
            end

            def format_package_write_refusal(path, entry, name)
              dir = name ? "#{entry}/#{name}" : nil
              what = name ? "the installed package #{name}" : 'an installed node_modules tree'
              change = 'Installed packages are read-only: the next install replaces that file and a deploy never ' \
                       'carries it. Change its behaviour from your app instead (its options, your own handler, a ' \
                       'bond), and where the package itself is wrong, report it rather than patching it here. ' \
                       'Reading these files is fine.'
              restore = name && dir ? package_restore_hint(name, dir) : ''
              "Not written: #{path} is inside #{what} (node_modules). #{change}#{restore}"
            end

            def package_restore_hint(name, dir)
              ' If you have already overwritten one there, restore the package before anything else: ' \
                "`npm pack #{name}@<version>` (the version is in #{dir}/package.json), then " \
                "`tar -xzf <the tarball npm pack printed> --strip-components=1 -C #{dir}` — never a hand-edit."
            end
          end

          extend InstalledPackageChecks

          class << self
            private

            def format_replacement_failure(failure, total)
              head = failure[:start].to_s.empty? ? '' : " (its old_string starts \"#{failure[:start]}\")"
              "Replacement #{failure[:index]} of #{total} failed#{head}:\n#{failure[:message]}"
            end

            def extract_error_field(error, field)
              return Support.lookup(error, field).to_s if error.is_a?(Hash)
              return error.public_send(field).to_s if error.respond_to?(field)

              field == :name ? error.class.name.to_s : error.to_s
            end
          end
        end
      end
    end
  end
end
