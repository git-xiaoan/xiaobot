/**
 * shotium 错误类型
 *
 * 单独一个文件而不是放进 `shared/errors.js`：渲染是可独立使用的工具，
 * 让 `errors.js` 反过来 import 渲染模块的语义没有必要。
 */
export class ShotiumError extends Error {
    constructor(message, options = {}) {
        super(message, options);
        this.name = 'ShotiumError';
    }
}
