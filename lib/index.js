/**
 * 工具层入口：dsh-agent-desktop 插件（DSH cordis 宿主端）。
 *
 * 分层：
 *   cli.js             定位 / 执行 agent-desktop CLI、解析 JSON 信封
 *   register-tools.js  九个 ad_* 工具的 defineTool
 *   tool-helpers.js    渲染 / safe / makeRegister
 *   index.js           插件元数据 + apply
 *
 * 契约要点：
 *   - export const inject = ['tools']
 *   - parameters 是「属性名 → 定义」扁平映射
 *   - 任何 CLI / 解析异常都不得抛到宿主：统一 ok:false + 中文 summary
 */

import { registerAllTools } from './register-tools.js';

export const name = 'dsh-agent-desktop';

/** 声明依赖的宿主服务；少了这一行 cordis 会拒绝 ctx.tools。 */
export const inject = ['tools'];

/**
 * @param {object} ctx cordis 上下文
 * @param {object} [config] 插件配置（cliPath）
 */
export function apply(ctx, config = {}) {
  registerAllTools(ctx, config ?? {});
}
