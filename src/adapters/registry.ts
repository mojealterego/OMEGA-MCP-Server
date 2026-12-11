export type AdapterCapability = "read" | "write" | "execute";
export interface AdapterDescriptor {
  readonly id: string;
  readonly capabilities: readonly AdapterCapability[];
  readonly enabled: boolean;
  readonly status: "available" | "disabled" | "not_implemented";
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, AdapterDescriptor>();

  register(descriptor: AdapterDescriptor): void {
    if (!/^[a-z][a-z0-9-]{1,47}$/.test(descriptor.id)) throw new Error("Invalid adapter id");
    if (this.adapters.has(descriptor.id)) throw new Error("Adapter already registered");
    this.adapters.set(descriptor.id, Object.freeze({
      ...descriptor, capabilities: Object.freeze([...descriptor.capabilities])
    }));
  }

  list(): readonly AdapterDescriptor[] {
    return Object.freeze([...this.adapters.values()]);
  }

  requireEnabled(id: string, capability: AdapterCapability): AdapterDescriptor {
    const adapter = this.adapters.get(id);
    if (!adapter || !adapter.enabled || adapter.status !== "available") {
      throw new Error("Adapter unavailable");
    }
    if (!adapter.capabilities.includes(capability)) throw new Error("Capability denied");
    return adapter;
  }
}
