import 'reflect-metadata'
import {
  type DynamicModule,
  type FactoryProvider,
  Global,
  Injectable,
  Module,
  type Provider,
} from '@nestjs/common'

import {
  bond,
  get,
  getAll,
  isBonded,
  type ProviderRegistry,
  registry,
  require as bondRequire,
  unbond,
} from '@molecule/api-bond'

import type { MoleculeBondSpec, MoleculeModuleOptions } from './types.js'

/** NestJS DI injection token for the underlying `@molecule/api-bond` registry. */
export const MOLECULE_BOND_REGISTRY = Symbol.for('molecule:bond:registry')

/** NestJS DI injection token for the active `@molecule/api-process-lifecycle` provider. */
export const MOLECULE_LIFECYCLE_PROVIDER = Symbol.for('molecule:lifecycle:provider')

/**
 * Returns the deterministic NestJS DI token for a Molecule bond category (and optional name).
 * @param category - Bond category registered in `@molecule/api-bond` (e.g. `'database'`, `'email'`).
 * @param name - Optional named provider key within the category (e.g. `'stripe'`).
 * @returns A string injection token usable with `@Inject(...)` or `app.get(...)`.
 */
export function moleculeBondToken(category: string, name?: string): string {
  return name !== undefined ? `molecule:bond:${category}:${name}` : `molecule:bond:${category}`
}

/**
 * Creates a NestJS `FactoryProvider` that resolves a Molecule bond from `@molecule/api-bond`.
 * @param spec - Category string or `{ category, name?, optional? }` bond descriptor.
 * @returns A NestJS `FactoryProvider` keyed by {@link moleculeBondToken}.
 */
export function createBondProvider(spec: MoleculeBondSpec): FactoryProvider {
  const category = typeof spec === 'string' ? spec : spec.category
  const name = typeof spec === 'string' ? undefined : spec.name
  const optional = typeof spec === 'string' ? false : Boolean(spec.optional)
  return {
    provide: moleculeBondToken(category, name),
    useFactory: (): unknown => {
      if (optional) {
        return name !== undefined ? get(category, name) : get(category)
      }
      return name !== undefined ? bondRequire(category, name) : bondRequire(category)
    },
  }
}

/**
 * Injectable NestJS service bridging NestJS's dependency injection container with
 * Molecule's runtime bond registry (`@molecule/api-bond`).
 */
export class MoleculeBondService {
  /** Underlying shared `@molecule/api-bond` registry instance. */
  readonly registry: ProviderRegistry = registry

  /**
   * Retrieves a bonded provider by category (and optional provider name), or `undefined`.
   * @param type - Provider category.
   * @param name - Optional named provider key.
   * @returns The bonded provider, or `undefined`.
   */
  get<T = unknown>(type: string, name?: string): T | undefined {
    return name !== undefined ? get<T>(type, name) : get<T>(type)
  }

  /**
   * Retrieves a required bonded provider by category (and optional provider name), throwing if absent.
   * @param type - Provider category.
   * @param name - Optional named provider key.
   * @returns The bonded provider.
   */
  require<T = unknown>(type: string, name?: string): T {
    return name !== undefined ? bondRequire<T>(type, name) : bondRequire<T>(type)
  }

  /**
   * Retrieves all named providers bonded under a category.
   * @param type - Provider category.
   * @returns Map from provider name to provider instance.
   */
  getAll<T = unknown>(type: string): Map<string, T> {
    return getAll<T>(type)
  }

  /**
   * Registers a singleton or named provider in `@molecule/api-bond`.
   * @param type - Provider category.
   * @param nameOrProvider - Provider name (when passing 3 args) or provider instance (when passing 2 args).
   * @param provider - Named provider instance.
   */
  bond(type: string, nameOrProvider: unknown, provider?: unknown): void {
    if (typeof nameOrProvider === 'string' && provider !== undefined) {
      bond(type, nameOrProvider, provider)
    } else {
      bond(type, nameOrProvider)
    }
  }

  /**
   * Checks whether a singleton or named provider is currently bonded.
   * @param type - Provider category.
   * @param name - Optional named provider key.
   * @returns `true` if bonded.
   */
  isBonded(type: string, name?: string): boolean {
    return name !== undefined ? isBonded(type, name) : isBonded(type)
  }

  /**
   * Removes a singleton or named provider from `@molecule/api-bond`.
   * @param type - Provider category.
   * @param name - Optional named provider key.
   * @returns `true` if a provider was removed.
   */
  unbond(type: string, name?: string): boolean {
    return name !== undefined ? unbond(type, name) : unbond(type)
  }
}

Injectable()(MoleculeBondService)

/**
 * Global NestJS module exposing Molecule's bond registry (`MoleculeBondService`,
 * `MOLECULE_BOND_REGISTRY`), process lifecycle (`MOLECULE_LIFECYCLE_PROVIDER`), and
 * optional bond DI tokens (`moleculeBondToken`) across the NestJS DI container.
 */
export class MoleculeModule {
  /**
   * Configures `MoleculeModule` as a global dynamic module for the NestJS application root.
   * @param options - Bonds, lifecycle provider, and optional application modules/controllers/providers.
   * @returns A NestJS `DynamicModule` ready for `NestFactory.create(...)`.
   */
  static forRoot(options: MoleculeModuleOptions = {}): DynamicModule {
    const bondProviders = (options.bonds ?? []).map(createBondProvider)
    const bondTokens = bondProviders.map((provider) => provider.provide)
    const providers: Provider[] = [
      MoleculeBondService,
      { provide: MOLECULE_BOND_REGISTRY, useValue: registry },
      ...bondProviders,
      ...(options.providers ?? []),
    ]
    const exportsList: NonNullable<DynamicModule['exports']> = [
      MoleculeBondService,
      MOLECULE_BOND_REGISTRY,
      ...bondTokens,
      ...(options.exports ?? []),
    ]
    if (options.lifecycle) {
      providers.push({ provide: MOLECULE_LIFECYCLE_PROVIDER, useValue: options.lifecycle })
      exportsList.push(MOLECULE_LIFECYCLE_PROVIDER)
    }
    return {
      module: MoleculeModule,
      global: true,
      imports: options.imports ?? [],
      controllers: options.controllers ?? [],
      providers,
      exports: exportsList,
    }
  }

  /**
   * Exposes additional Molecule bond categories as NestJS DI tokens within a feature module.
   * @param bonds - Bond categories or descriptors to register and export.
   * @returns A feature-scoped NestJS `DynamicModule`.
   */
  static forFeature(bonds: readonly MoleculeBondSpec[]): DynamicModule {
    const bondProviders = bonds.map(createBondProvider)
    return {
      module: MoleculeModule,
      providers: bondProviders,
      exports: bondProviders.map((provider) => provider.provide),
    }
  }
}

Global()(MoleculeModule)
Module({
  providers: [MoleculeBondService, { provide: MOLECULE_BOND_REGISTRY, useValue: registry }],
  exports: [MoleculeBondService, MOLECULE_BOND_REGISTRY],
})(MoleculeModule)
