# frozen_string_literal: true

require_relative 'common_steps'

module Molecule
  module CI
    # Android job builder for Capacitor mobile releases.
    module MobileAndroid
      ANDROID_IF = "github.event_name != 'workflow_dispatch' || " \
                   "inputs.platform == 'all' || inputs.platform == 'android'"
      GRADLE_RUN = [
        'if [ -n "$ANDROID_KEYSTORE_PASSWORD" ] && [ -n "$ANDROID_KEY_ALIAS" ] && [ -n "$ANDROID_KEY_PASSWORD" ]; then',
        '  ./gradlew bundleRelease \\',
        '    "-Pandroid.injected.signing.store.file=$PWD/$ANDROID_KEYSTORE_PATH" \\',
        '    "-Pandroid.injected.signing.store.password=$ANDROID_KEYSTORE_PASSWORD" \\',
        '    "-Pandroid.injected.signing.key.alias=$ANDROID_KEY_ALIAS" \\',
        '    "-Pandroid.injected.signing.key.password=$ANDROID_KEY_PASSWORD"',
        'else',
        '  ./gradlew bundleRelease',
        'fi'
      ].join("\n")
      PLAY_UPLOAD_RUN = [
        'printf "%s" "$GOOGLE_PLAY_SERVICE_ACCOUNT_JSON" > play-service-account.json',
        'chmod 600 play-service-account.json',
        'trap "rm -f play-service-account.json android/release.keystore" EXIT',
        'fastlane android deploy track:"${ANDROID_TRACK}"'
      ].join("\n")

      module_function

      def job(cfg)
        {
          name: 'Build & Submit Android (Google Play)', 'runs-on': 'ubuntu-latest', if: ANDROID_IF,
          steps: setup_steps(cfg) + build_steps(cfg) + publish_steps(cfg)
        }
      end

      def setup_steps(cfg)
        [
          CommonSteps.checkout, CommonSteps.setup_node(cfg[:node_version]),
          CommonSteps.setup_java(cfg[:java_version]),
          { name: 'Setup Android SDK', uses: 'android-actions/setup-android@v3' },
          CommonSteps.npm_install, MobileRelease.web_build_step(cfg[:workdir]),
          MobileRelease.with_workdir({ name: 'Sync Capacitor Android project', run: 'npx cap sync android' },
                                     cfg[:workdir])
        ]
      end

      def build_steps(cfg)
        android_dir = cfg[:app_dir] == '.' ? 'android' : "#{cfg[:app_dir]}/android"
        aab_path = "#{android_dir}/app/build/outputs/bundle/release/app-release.aab"
        [
          decode_keystore_step(cfg[:workdir]),
          { name: 'Build release Android App Bundle (.aab)', 'working-directory': android_dir,
            run: GRADLE_RUN, env: gradle_env },
          { name: 'Upload Android App Bundle artifact', uses: 'actions/upload-artifact@v4',
            with: { name: 'android-release-aab', path: aab_path } }
        ]
      end

      def decode_keystore_step(workdir)
        run = [
          'printf "%s" "$ANDROID_KEYSTORE_BASE64" | base64 --decode > android/release.keystore',
          'chmod 600 android/release.keystore'
        ].join("\n")
        MobileRelease.with_workdir(
          { name: 'Decode Android signing keystore', if: "secrets.ANDROID_KEYSTORE_BASE64 != ''",
            run:, env: { ANDROID_KEYSTORE_BASE64: '${{ secrets.ANDROID_KEYSTORE_BASE64 }}' } }, workdir
        )
      end

      def gradle_env
        {
          ANDROID_KEYSTORE_PATH: 'release.keystore',
          ANDROID_KEYSTORE_PASSWORD: '${{ secrets.ANDROID_KEYSTORE_PASSWORD }}',
          ANDROID_KEY_ALIAS: '${{ secrets.ANDROID_KEY_ALIAS }}',
          ANDROID_KEY_PASSWORD: '${{ secrets.ANDROID_KEY_PASSWORD }}'
        }
      end

      def publish_steps(cfg)
        [
          CommonSteps.setup_ruby(cfg[:ruby_version], bundler_cache: false),
          { name: 'Install Fastlane', run: 'gem install fastlane --no-document' },
          MobileRelease.with_workdir(
            { name: 'Upload to Google Play', if: "secrets.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON != ''",
              run: PLAY_UPLOAD_RUN, env: play_env(cfg[:android_track]) }, cfg[:workdir]
          )
        ]
      end

      def play_env(track)
        {
          GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: '${{ secrets.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON }}',
          PLAY_SERVICE_ACCOUNT_JSON_PATH: 'play-service-account.json',
          ANDROID_KEYSTORE_PATH: 'android/release.keystore',
          ANDROID_KEYSTORE_PASSWORD: '${{ secrets.ANDROID_KEYSTORE_PASSWORD }}',
          ANDROID_KEY_ALIAS: '${{ secrets.ANDROID_KEY_ALIAS }}',
          ANDROID_KEY_PASSWORD: '${{ secrets.ANDROID_KEY_PASSWORD }}',
          ANDROID_TRACK: "${{ inputs.android_track || '#{track}' }}"
        }
      end
    end

    # iOS job builder for Capacitor mobile releases.
    module MobileIos
      IOS_IF = "github.event_name != 'workflow_dispatch' || inputs.platform == 'all' || inputs.platform == 'ios'"

      module_function

      def job(cfg)
        {
          name: 'Build & Submit iOS (App Store Connect)', 'runs-on': cfg[:macos_runner], if: IOS_IF,
          steps: setup_steps(cfg) + build_steps(cfg)
        }
      end

      def setup_steps(cfg)
        [
          CommonSteps.checkout, CommonSteps.setup_node(cfg[:node_version]),
          CommonSteps.setup_ruby(cfg[:ruby_version], bundler_cache: false),
          { name: 'Install Fastlane', run: 'gem install fastlane --no-document' },
          CommonSteps.npm_install, MobileRelease.web_build_step(cfg[:workdir]),
          MobileRelease.with_workdir({ name: 'Sync Capacitor iOS project', run: 'npx cap sync ios' }, cfg[:workdir])
        ]
      end

      def build_steps(cfg)
        ios_dir = cfg[:app_dir] == '.' ? 'ios/App' : "#{cfg[:app_dir]}/ios/App"
        ipa_path = "#{"#{cfg[:app_dir]}/" unless cfg[:app_dir] == '.'}*.ipa"
        [
          { name: 'Install CocoaPods dependencies (when Podfile exists)', 'working-directory': ios_dir,
            run: 'if [ -f Podfile ]; then pod install --repo-update; fi' },
          testflight_step(cfg[:workdir]),
          { name: 'Upload iOS IPA artifact', uses: 'actions/upload-artifact@v4', if: 'always()',
            with: { name: 'ios-release-ipa', path: ipa_path, 'if-no-files-found': 'ignore' } }
        ]
      end

      def testflight_step(workdir)
        MobileRelease.with_workdir(
          { name: 'Build signed IPA & upload to TestFlight',
            if: "secrets.APP_STORE_CONNECT_API_KEY_ID != ''", run: 'fastlane ios beta', env: ios_env }, workdir
        )
      end

      def ios_env
        {
          APP_STORE_CONNECT_API_KEY_ID: '${{ secrets.APP_STORE_CONNECT_API_KEY_ID }}',
          APP_STORE_CONNECT_ISSUER_ID: '${{ secrets.APP_STORE_CONNECT_ISSUER_ID }}',
          APP_STORE_CONNECT_API_KEY_BASE64: '${{ secrets.APP_STORE_CONNECT_API_KEY_BASE64 }}',
          MATCH_GIT_URL: '${{ secrets.MATCH_GIT_URL }}',
          MATCH_PASSWORD: '${{ secrets.MATCH_PASSWORD }}'
        }
      end
    end

    # Mobile store release workflow builder for Capacitor iOS & Android apps.
    module MobileRelease
      module_function

      def build(options = {})
        cfg = resolve_options(options)
        jobs = {}
        jobs[:android] = MobileAndroid.job(cfg) if cfg[:platforms].include?('android')
        jobs[:ios] = MobileIos.job(cfg) if cfg[:platforms].include?('ios')
        { name: 'Mobile Release', on: triggers(cfg), jobs: }
      end

      def resolve_options(options)
        app_dir = opt(options, :appDir, :app_dir, 'app')
        {
          app_dir:, workdir: app_dir == '.' ? nil : app_dir, platforms: options[:platforms] || %w[android ios],
          node_version: opt(options, :nodeVersion, :node_version, '22'),
          java_version: opt(options, :javaVersion, :java_version, '21'),
          ruby_version: opt(options, :rubyVersion, :ruby_version, '3.3'),
          macos_runner: opt(options, :macosRunner, :macos_runner, 'macos-15'),
          android_track: opt(options, :androidTrack, :android_track, 'internal'),
          tag_pattern: opt(options, :tagPattern, :tag_pattern, 'mobile-v*')
        }
      end

      def opt(options, camel, snake, fallback)
        options[camel] || options[snake] || fallback
      end

      def triggers(cfg)
        { push: { tags: [cfg[:tag_pattern]] }, workflow_dispatch: { inputs: dispatch_inputs(cfg[:android_track]) } }
      end

      def dispatch_inputs(track)
        {
          platform: { description: 'Mobile platform to build and submit', required: true,
                      default: 'all', type: 'choice', options: %w[all android ios] },
          android_track: { description: 'Google Play release track', required: false,
                           default: track, type: 'choice', options: %w[internal alpha beta production] }
        }
      end

      def web_build_step(workdir)
        with_workdir({ name: 'Build web bundle for mobile', run: 'npm run build',
                       env: { VITE_API_URL: '${{ secrets.VITE_API_URL }}' } }, workdir)
      end

      def with_workdir(step, workdir)
        return step unless workdir

        out = {}
        step.each do |key, val|
          out[key] = val
          out[:'working-directory'] = workdir if key == :name
        end
        out
      end
    end
  end
end
