// Cloudflare Workers KV 的结构化类型。
//
// 仓库没有安装 workers-types（`@cloudflare/workers-types`），Worker 运行时由
// wrangler 注入 `KVNamespace` 全局类型，但业务代码跑在 Node 侧（页面/路由/测试）
// 时拿不到它。这里用结构化类型描述我们用到的几个方法，Worker 入口与存储适配器
// 都能直接复用，不必依赖 workers-types。
export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}
