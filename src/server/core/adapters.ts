import type { ObservatoryConfig } from "./config.js";
import type {
  AdapterCapabilityDto,
  CapabilitiesDto,
  ConsoleAdapter,
  FlairGateway,
} from "./types.js";

const VALID_ADAPTER_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * Progressive capability registry for optional TPS / Bob / CLI adapters.
 * Core Flair views work with zero adapters registered.
 */
export class AdapterRegistry {
  readonly #adapters = new Map<string, ConsoleAdapter>();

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

  async detectActive(): Promise<readonly AdapterCapabilityDto[]> {
    const active: AdapterCapabilityDto[] = [];
    for (const adapter of this.#adapters.values()) {
      let available = false;
      try {
        available = Boolean(await adapter.detect());
      } catch {
        available = false;
      }
      if (available) {
        active.push({
          id: adapter.id,
          label: adapter.label,
          version: adapter.version,
          description: adapter.description,
          features: [...adapter.getFeatures()],
        });
      }
    }
    return active;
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
