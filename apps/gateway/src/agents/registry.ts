import type { ProviderKind } from './ownership/process-fence.ts';
import type { AgentDriver, AgentInstance } from './types.ts';

const defaultProviderInstanceId = 'default';

interface DefaultProviderRegistration {
  driver: AgentDriver;
  config: unknown;
}

class AgentRuntimeRegistry {
  private readonly drivers = new Map<ProviderKind, AgentDriver>();
  private readonly instances = new Map<string, AgentInstance>();

  registerDriver(driver: AgentDriver): void {
    if (this.drivers.has(driver.kind))
      throw new Error(`agent driver already registered: ${driver.kind}`);
    this.drivers.set(driver.kind, driver);
  }

  createInstance(kind: ProviderKind, config: unknown): AgentInstance {
    const driver = this.drivers.get(kind);
    if (!driver) throw new Error(`agent driver is not registered: ${kind}`);
    const instance = driver.createInstance(config);
    const key = instanceKey(kind, instance.id);
    if (this.instances.has(key))
      throw new Error(`agent instance already registered: ${kind}/${instance.id}`);
    this.instances.set(key, instance);
    return instance;
  }

  instance(kind: ProviderKind, id = defaultProviderInstanceId): AgentInstance | null {
    return this.instances.get(instanceKey(kind, id)) ?? null;
  }
}

export function createDefaultAgentRuntimeRegistry(input: {
  claude: DefaultProviderRegistration;
  opencode: DefaultProviderRegistration;
}): AgentRuntimeRegistry {
  const registry = new AgentRuntimeRegistry();
  registry.registerDriver(input.claude.driver);
  registry.registerDriver(input.opencode.driver);
  const claude = registry.createInstance('claude', input.claude.config);
  const opencode = registry.createInstance('opencode', input.opencode.config);
  if (claude.id !== defaultProviderInstanceId || opencode.id !== defaultProviderInstanceId) {
    throw new Error(`default agent instances must use the id: ${defaultProviderInstanceId}`);
  }
  return registry;
}

function instanceKey(kind: ProviderKind, id: string): string {
  return `${kind}\0${id}`;
}
