/**
 * TypeScript type definitions mirroring the GitHub Actions workflow YAML schema.
 *
 * @module
 */

/**
 * Defines when a workflow runs — which branches, tags, paths, schedules,
 * or manual triggers activate it. Maps to the `on:` key in workflow YAML.
 */
export interface WorkflowTrigger {
  push?: {
    branches?: string[]
    tags?: string[]
    paths?: string[]
    'paths-ignore'?: string[]
  }
  pull_request?: {
    branches?: string[]
    types?: string[]
  }
  workflow_dispatch?: {
    inputs?: Record<
      string,
      {
        description: string
        required?: boolean
        default?: string
        type?: 'string' | 'boolean' | 'choice' | 'environment'
        options?: string[]
      }
    >
  }
  schedule?: Array<{ cron: string }>
  delete?: Record<string, never>
}

/**
 * A single step within a workflow job. Each step either runs a shell command (`run`)
 * or uses a GitHub Action (`uses`), with optional environment variables and conditionals.
 */
export interface WorkflowStep {
  name?: string
  id?: string
  uses?: string
  run?: string
  with?: Record<string, string | number | boolean>
  env?: Record<string, string>
  if?: string
  'working-directory'?: string
  'continue-on-error'?: boolean
  'timeout-minutes'?: number
}

/**
 * A workflow job that runs on a specified runner. Contains an ordered list of steps,
 * optional service containers (e.g. Postgres, Redis), matrix strategy, and job dependencies.
 */
export interface WorkflowJob {
  name?: string
  'runs-on': string | string[]
  needs?: string | string[]
  if?: string
  env?: Record<string, string>
  strategy?: {
    matrix?: Record<string, unknown[]>
    'fail-fast'?: boolean
    'max-parallel'?: number
  }
  steps: WorkflowStep[]
  services?: Record<
    string,
    {
      image: string
      ports?: string[]
      env?: Record<string, string>
      options?: string
    }
  >
  outputs?: Record<string, string>
  'timeout-minutes'?: number
}

/**
 * Options for {@link workflows.mobileRelease}.
 */
export interface MobileReleaseOptions {
  /**
   * Relative path to the web/Capacitor frontend workspace (default: `'app'` for
   * Molecule monorepos; pass `'.'` for single-package projects).
   */
  appDir?: string
  /**
   * Platforms to include jobs for (default: `['android', 'ios']`).
   */
  platforms?: Array<'android' | 'ios'>
  /**
   * Node.js version to install on both runners (default: `'22'`).
   */
  nodeVersion?: string
  /**
   * Java JDK major version for Android Gradle builds (default: `'21'`).
   */
  javaVersion?: string
  /**
   * Ruby version for Fastlane steps (default: `'3.3'`).
   */
  rubyVersion?: string
  /**
   * GitHub Actions macOS runner for iOS builds (default: `'macos-15'`).
   */
  macosRunner?: string
  /**
   * Default Google Play release track (`'internal'`, `'alpha'`, `'beta'`, `'production'`).
   * Defaults to `'internal'` so automated builds stage safely before production rollout.
   */
  androidTrack?: 'internal' | 'alpha' | 'beta' | 'production'
  /**
   * Tag pattern that triggers automated store builds (default: `'mobile-v*'`).
   */
  tagPattern?: string
}

/**
 * Complete workflow configuration that maps to a `.github/workflows/*.yml` file.
 * Contains the workflow name, trigger rules, optional global environment variables,
 * concurrency settings, and one or more jobs.
 */
export interface WorkflowConfig {
  name: string
  on: WorkflowTrigger
  env?: Record<string, string>
  concurrency?: {
    group: string
    'cancel-in-progress'?: boolean
  }
  jobs: Record<string, WorkflowJob>
}
