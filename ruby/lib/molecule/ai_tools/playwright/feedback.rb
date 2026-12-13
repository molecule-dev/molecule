# frozen_string_literal: true

require 'json'
require_relative '../analysis/support'
require_relative 'feedback/controller'
require_relative 'feedback/runner'

module Molecule
  module Core
    module AiTools
      module Playwright
        # Explicit Playwright checkpoint controller, source reader, and single-spec runner.
        module Feedback
          SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|json|mdx?)\z/i

          module_function

          def playwright_feedback_source?(path)
            SOURCE_EXT_RE.match?(path.to_s)
          end

          singleton_class.alias_method(:is_playwright_feedback_source, :playwright_feedback_source?)

          def create_playwright_feedback(options)
            Controller.new(options)
          end

          def read_feedback_sources(backend, source_roots, suite_files)
            roots = Array(source_roots)
            suites = Array(suite_files)
            return [] if roots.empty? && suites.empty?

            result = run_source_reader(backend, roots + suites)
            return [] unless Analysis::Support.fetch_key(result, :exitCode)&.zero?

            parse_feedback_sources(Analysis::Support.fetch_key(result, :stdout).to_s)
          end

          def run_playwright_feedback(backend, spec, source_files, revision, options)
            SpecRunner.new(backend, spec, source_files, revision, options).execute
          end

          def run_source_reader(backend, targets)
            program = source_reader_program(targets)
            cmd = "node -e #{Analysis::Support.shell_quote(program)}"
            return backend.run(cmd, { timeout: 10_000 }) if backend.respond_to?(:run)

            Analysis::Support.fetch_key(backend, :run).call(cmd, { timeout: 10_000 })
          end

          def source_reader_program(targets)
            <<~JS
              const fs=require('node:fs'),p=require('node:path');const seen=new Set(),out=[];let bytes=0;
              const read=f=>{if(seen.has(f)||out.length>=1000||bytes>=4000000)return;seen.add(f);try{const s=fs.lstatSync(f);if(s.isSymbolicLink())return;if(s.isDirectory()){for(const n of fs.readdirSync(f))if(!['node_modules','.git','dist','build'].includes(n))read(p.join(f,n));}else if(/\\.[cm]?[jt]sx?$/.test(f)&&s.size<=250000){const content=fs.readFileSync(f,'utf8');bytes+=content.length;out.push({path:f,content});}}catch{}};
              for(const f of #{JSON.generate(targets)})read(f);process.stdout.write(JSON.stringify(out));
            JS
          end

          def parse_feedback_sources(stdout)
            parsed = JSON.parse(stdout)
            return [] unless parsed.is_a?(Array)

            parsed.filter_map do |entry|
              next unless entry.is_a?(Hash) && entry['path'].is_a?(String) && entry['content'].is_a?(String)

              { path: entry['path'], content: entry['content'] }
            end
          rescue JSON::ParserError
            []
          end
        end
      end
    end
  end
end
