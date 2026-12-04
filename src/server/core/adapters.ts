import type { ObservatoryConfig } from "./config.js";
import type {
  AdapterCapabilityDto,
  CapabilitiesDto,
  ConsoleAdapter,
  FlairGateway,
} from "./types.js";

const VALID_ADAPTER_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const DEFAULT_DETECT_TIMEOUT_MS = 2_000;

export async function detectAdapterWithTimeout(
  adapter: ConsoleAdapter,
  timeoutMs = DEFAULT_DETECT_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const probe = Promise.resolve().then(() => adapter.detect());
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return Boolean(await Promise.race([probe, timeout]));
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Progressive capability registry for optional TPS / Bob / CLI adapters.
 * Core Flair views work with zero adapters registered.
 */
export class AdapterRegistry {
  readonly #adapters = new Map<string, ConsoleAdapter>();
  readonly #detectTimeoutMs: number;

  constructor(opts?: { readonly detectTimeoutMs?: number }) {
    this.#detectTimeoutMs = opts?.detectTimeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS;
  }

  register(adapter: ConsoleAdapter): void {
    if (!VALID_ADAPTER_ID.test(adapter.id)) {
      throw new Error(`Invalid adapter id "${adapter.id}"`);
    }
    if (this.#adapters.has(adapter.id)) {
      throw new Error(`Duplicate console adapter id "${adapter.id}"`);
    }
    this.#adapters.set(adapter.id, adapter);
  }

  get(id: string): ConsoleAdapter | undefined {
    return this.#adapters.get(id);
  }

  list(): readonly ConsoleAdapter[] {
    return [...this.#adapters.values()];
  }

  async isAdapterActive(adapter: ConsoleAdapter): Promise<boolean> {
    return detectAdapterWithTimeout(adapter, this.#detectTimeoutMs);
  }

  async detectActive(): Promise<readonly AdapterCapabilityDto[]> {
    const results = await Promise.all(
      [...this.#adapters.values()].map(async (adapter): Promise<AdapterCapabilityDto | null> => {
        try {
          const available = await detectAdapterWithTimeout(adapter, this.#detectTimeoutMs);
          if (!available) return null;
          return {
            id: adapter.id,
            label: adapter.label,
            version: adapter.version,
            description: adapter.description,
            features: [...adapter.getFeatures()],
          };
        } catch {
          return null;
        }
      }),
    );
    return results.filter((item): item is AdapterCapabilityDto => item !== null);
  }
}

export async function buildCapabilities(
  config: ObservatoryConfig,
  flair: FlairGateway,
  adapters: AdapterRegistry,
): Promise<CapabilitiesDto> {
  const [flairCaps, activeAdapters] = await Promise.all([
    flair.probeCapabilities(),
    adapters.detectActive(),
  ]);

  return {
    basePath: config.basePath,
    product: {
      name: "TPS Observatory",
      version: config.version,
    },
    flair: flairCaps,
    adapters: activeAdapters,
  };
}
