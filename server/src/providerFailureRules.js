/**
 * 渠道专属失败规则：实现已下沉到 shared/providerFailureRules.js（前后端同一份纯数据 + 匹配器）。
 *
 * 这里保留原路径转导出：server 侧既有 import（proxy / failurePolicy / lockRules / 测试）
 * 不用改；前端展示规则表时直接从 shared 引，不再把 server 模块拉进浏览器包。
 */

export * from '../../shared/providerFailureRules.js';
