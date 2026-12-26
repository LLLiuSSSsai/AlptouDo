
/**
 * 进程内的全局名称注册表，维护 成员名 → agentId 的映射。
 * SendMessage 用它把用户/LLM 给的收件人名字解析成投递用的标识。
 */
export class NameRegistry {
  private names = new Map<string, string>();

  /** 登记一个 名字 → agentId 映射。 */
  register(name: string, agentId: string): void {
    this.names.set(name, agentId);
  }

  /**
   * 把名字或 ID 解析成 agentId：先按名字查；传入的本身就是 ID 则原样返回；
   * 都查不到返回 undefined。
   */
  resolve(nameOrId: string): string | undefined {
    const byName = this.names.get(nameOrId);
    if (byName !== undefined) return byName;
    for (const id of this.names.values()) {
      if (id === nameOrId) return nameOrId;
    }
    return undefined;
  }

  /** 移除一个名字的映射。 */
  unregister(name: string): void {
    this.names.delete(name);
  }

  /** 清空全部映射，主要用于测试隔离。 */
  clear(): void {
    this.names.clear();
  }
}

let instance: NameRegistry | undefined;

/** 返回全局单例注册表。 */
export function getNameRegistry(): NameRegistry {
  if (!instance) instance = new NameRegistry();
  return instance;
}
