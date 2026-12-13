import { bond, reset, unbondAll, validateBonds } from '@molecule/api-bond'
import {
  assertDeployable,
  ENDPOINT_NAME_RE,
  getAllProviders,
  getProvider,
  getProviderByName,
  hasProvider,
  requireProvider,
  setProvider,
} from '@molecule/api-model-hosting'

const catchMsg = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}

const out = {}

// 1. Bond behavior
out.unbonded = {
  has: hasProvider(),
  get: getProvider(),
  requireErr: catchMsg(() => requireProvider()),
  validateErr: catchMsg(() => validateBonds()),
}

const p1 = { name: 'cloud-run' }
const p2 = { name: 'modal' }
const p3 = { name: 'docker' }

// Bond only one named provider directly (no singleton)
bond('model-hosting', 'cloud-run', p1)
out.singleDirectNamed = {
  has: hasProvider(),
  hasByName: hasProvider('cloud-run'),
  hasOther: hasProvider('modal'),
  get: getProvider()?.name ?? null,
  require: requireProvider().name,
  byName: getProviderByName('cloud-run')?.name ?? null,
}

// Bond second named provider directly (no singleton) -> ambiguous -> null
bond('model-hosting', 'modal', p2)
out.twoDirectNamed = {
  has: hasProvider(),
  get: getProvider()?.name ?? null,
  requireErr: catchMsg(() => requireProvider()),
  allNames: [...getAllProviders().keys()],
}

unbondAll('model-hosting')

// setProvider(name, provider) promotes first to singleton
setProvider('cloud-run', p1)
setProvider('modal', p2)
out.namedViaSetProvider = {
  has: hasProvider(),
  get: getProvider()?.name ?? null,
  byName: getProviderByName('modal')?.name ?? null,
  allNames: [...getAllProviders().keys()],
}

// setProvider(provider) overrides singleton
setProvider(p3)
out.singletonOverride = {
  get: getProvider()?.name ?? null,
  allNames: [...getAllProviders().keys()],
}
validateBonds()

// 2. assertDeployable cases
const baseSpec = {
  name: 'laya-v1',
  image: 'ghcr.io/acme/laya:0.3.1',
  port: 8000,
  healthPath: '/health',
  accelerator: { kind: 'cpu' },
  region: 'us',
  scaling: { minInstances: 0, maxInstances: 3, idleTimeoutSeconds: 300 },
  access: 'private',
}

const fullCaps = {
  accelerators: ['cpu', 'nvidia-l4'],
  regions: ['us', 'eu'],
  scaleToZero: true,
  idleTimeoutRange: [60, 3600],
  platformAuth: true,
}

const dockerCaps = {
  accelerators: ['cpu'],
  regions: ['local'],
  scaleToZero: false,
  idleTimeoutRange: [0, 0],
  platformAuth: false,
}

const gpuOnlyCaps = {
  accelerators: ['nvidia-l4'],
  regions: ['us'],
  scaleToZero: true,
  idleTimeoutRange: [60, 3600],
  platformAuth: true,
}

const cases = [
  ['valid_cpu', baseSpec, fullCaps, 'cloud-run'],
  [
    'valid_gpu',
    { ...baseSpec, accelerator: { kind: 'gpu', minVramGb: 16 } },
    fullCaps,
    'cloud-run',
  ],
  [
    'valid_private_self_auth',
    {
      ...baseSpec,
      scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 0 },
      serverEnforcesAuth: true,
    },
    dockerCaps,
    'docker',
  ],
  ['bad_name_short', { ...baseSpec, name: 'a' }, fullCaps, 'cloud-run'],
  ['bad_name_upper', { ...baseSpec, name: 'BadName' }, fullCaps, 'cloud-run'],
  ['empty_image', { ...baseSpec, image: '   ' }, fullCaps, 'cloud-run'],
  ['bad_port_zero', { ...baseSpec, port: 0 }, fullCaps, 'cloud-run'],
  ['bad_port_float', { ...baseSpec, port: 80.5 }, fullCaps, 'cloud-run'],
  ['bad_health_path', { ...baseSpec, healthPath: 'health' }, fullCaps, 'cloud-run'],
  [
    'neg_min_instances',
    { ...baseSpec, scaling: { ...baseSpec.scaling, minInstances: -1 } },
    fullCaps,
    'cloud-run',
  ],
  [
    'max_below_min',
    { ...baseSpec, scaling: { minInstances: 3, maxInstances: 2, idleTimeoutSeconds: 300 } },
    fullCaps,
    'cloud-run',
  ],
  ['no_scale_to_zero', baseSpec, dockerCaps, 'docker'],
  [
    'idle_out_of_range',
    { ...baseSpec, scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 10 } },
    fullCaps,
    'cloud-run',
  ],
  ['no_cpu', baseSpec, gpuOnlyCaps, 'runpod'],
  [
    'gpu_zero_vram',
    { ...baseSpec, accelerator: { kind: 'gpu', minVramGb: 0 } },
    fullCaps,
    'cloud-run',
  ],
  [
    'no_gpu',
    {
      ...baseSpec,
      scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 0 },
      accelerator: { kind: 'gpu', minVramGb: 16 },
    },
    dockerCaps,
    'docker',
  ],
  [
    'private_no_auth',
    { ...baseSpec, scaling: { minInstances: 1, maxInstances: 2, idleTimeoutSeconds: 0 } },
    dockerCaps,
    'docker',
  ],
]

out.deployable = Object.fromEntries(
  cases.map(([label, spec, caps, name]) => [
    label,
    catchMsg(() => assertDeployable(spec, caps, name)),
  ]),
)
out.nameRegexMatches = {
  valid: ENDPOINT_NAME_RE.test('a0'),
  trailingDash: ENDPOINT_NAME_RE.test('abc-'),
}

reset()
process.stdout.write(JSON.stringify(out))
