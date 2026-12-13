import Schema from '@deepseek-ai/schemastery';
import { registerAllTools } from './register-tools.js';

export const name = 'dsh-agent-desktop';
export const inject = ['tools'];
export const Config = Schema.object({
  cliPath: Schema.string().description('agent-desktop 可执行文件的绝对路径，留空自动查找'),
});

export function apply(ctx, config = {}) {
  registerAllTools(ctx, config ?? {});
}
