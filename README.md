# DNS Negative Cache Coherence Validator

零依赖 Node.js 参考实现，用于验证递归解析器在服务地址切换、CNAME 链切换、NXDOMAIN、NODATA 和上游超时交错时的缓存一致性与恢复 SLO。

## 核心机制

- 严格 TTL：正缓存和负缓存都保存绝对过期时间，到期即视为未命中，不返回过期结果。
- 正负互斥：同一 `(name, type)` 的正应答与负应答相互替换，避免错误否定和失效地址共存。
- 负 TTL 钳制：按 SOA negative TTL 入缓存，并限制在 `500ms..5000ms`，保证恢复后 5 秒内可收敛。
- CNAME 链：逐跳缓存 CNAME 与最终记录；显式 CNAME 查询在第一跳返回，A/AAAA 查询合并完整答案。
- 超时不缓存：上游超时和黑洞只返回 `SERVFAIL`，绝不写入负缓存。
- 单飞合并：同一解析器内相同 `(name, type)` 的并发请求只发一次上游查询。
- 世代失效：控制面广播按名称清除所有解析器缓存，并提升 generation；跨切换的后台刷新结果不得写回。
- 固定内存：每个解析器使用字节预算和 LRU 淘汰，超预算单条目拒绝写入，内存始终不超过上限。

## 目录

- `src/cache.js`：TTL、正负互斥、LRU、世代和内存统计。
- `src/resolver.js`：递归解析、CNAME 链、单飞、重试和后台刷新。
- `src/fleet.js`：多解析器集群、失效广播、全集群探测和聚合指标。
- `src/upstream.js`：可注入故障的权威上游，支持 NXDOMAIN、NODATA、CNAME、超时和黑洞。
- `src/virtual-clock.js`：确定性虚拟时钟，保证仿真可复现。
- `src/simulator.js`：分阶段故障/恢复仿真和 SLO 计算。
- `bin/validate.js`：SLO 断言入口。
- `bin/benchmark.js`：真实时钟缓存命中 P99 基准。
- `test/`：缓存、解析器、集群和端到端 SLO 测试。

## 运行

```bash
npm test
npm run validate
npm run validate -- 42
npm run benchmark
npm run simulate
```

## 校验的 SLO

- 错误否定和错误地址返回为零。
- 同一时间点全集群对同一域名只返回一致且未过期的有效结果。
- 服务恢复后 5 秒内所有解析器收敛。
- 缓存命中 P99 不超过 3 毫秒。
- 有效负缓存命中率不低于 60%。
- 上游查询量不超过无缓存基线的 120%。
- 每个解析器缓存内存不超过固定字节预算。

## 仿真阶段

1. 初始有效地址与 CNAME 链。
2. 权威切换为 NXDOMAIN，同时广播失效。
3. 权威切换为 NODATA，同时广播失效。
4. 权威切换到失效地址段，叠加部分上游超时。
5. 权威恢复到有效地址段并广播失效，测量全集群收敛。

默认仿真和 10 个固定随机种子均通过校验。真实时钟基准中缓存命中 P99 约为 0.002 毫秒，显著低于 3 毫秒预算。
