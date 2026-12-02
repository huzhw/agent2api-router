/**
 * 权重判定合成层：渠道知识库（channelMeta.js）× 模型知识库（modelMeta.js）→「精度判定」列文案。
 * 两个知识库只管事实，判定口径集中在这里；模型清单与模型池两页共用，不分叉。
 * 模型身份走 resolveModelGroup：架构师配的归类映射（routing.modelAliases）优先于内置猜法，
 * 映射是架构师对「这个 id 是哪个模型」的断言，判定跟着断言走。
 */
import { resolveModelGroup, officialLabel, weightClassOf } from '../../shared/modelMeta.js';
import { lookupChannelMeta } from '../../shared/channelMeta.js';
import { lookupRouteVerdict } from '../../shared/routeMeta.js';

/**
 * 判定该中转给的是不是这个模型厂牌的官方原版权重，粒度到「渠道 × 模型」：
 *   - direct   ：有公开依据的厂牌直转，点名厂牌（GLM官方（智谱））；
 *   - platform ：渠道官方但上游形态（直转/自部署）未证，点名厂牌并标「上游未证」；
 *   - resale   ：官方渠道挂的第三方权重，按「无法确认」；
 *   - unknown / 非官方渠道 / 渠道未收录 / 模型未收录：一律「无法确认」。
 * 逐模型例外在 routeMeta.js（精确 / 前缀条目），没配的按渠道默认；依据是渠道形态 + 公开资料，非实测。
 * aliases = routing.modelAliases（可选；不传 = 只按内置知识库判定，行为与原来一致）。
 */
export function verdictOf(providerId, modelId, aliases = {}) {
    const channel = lookupChannelMeta(providerId);
    const meta = resolveModelGroup(providerId, modelId, aliases).meta;
    const route = lookupRouteVerdict(providerId, modelId);
    let verdictLine = '无法确认';
    let basisLine = '';
    if (channel === null) {
        // 渠道没收录情报，无从判定
        basisLine = '渠道未收录';
    } else if (channel.relay !== 'official') {
        // 非官方转发：消费端转API / 黑箱 / 平台自接，权重无证据
        basisLine = `${channel.label} · 无权重证据`;
    } else if (route.verdict === 'direct') {
        if (meta && meta.vendor) {
            // 有公开依据的厂牌直转：给到的就是厂牌原版权重，点名厂牌
            verdictLine = officialLabel(meta.vendor);
            basisLine = `${channel.label}直转${route.source === 'channel' ? '（渠道默认）' : ''}`;
        } else {
            // 官方来源渠道但知识库未收录该模型，点不出厂牌
            basisLine = '未收录该模型';
        }
    } else if (route.verdict === 'selfhost') {
        if (meta && meta.vendor) {
            // 官方自有算力部署开源权重：权重原版，但不是厂牌 API 直转
            verdictLine = `${meta.vendor}（自部署）`;
            basisLine = `${channel.label}：官方自有算力部署开源权重，非厂牌 API 直转`;
        } else {
            basisLine = '未收录该模型';
        }
    } else if (route.verdict === 'resale') {
        if (meta && meta.vendor) {
            // 官方渠道转售第三方额度 / 权重：来源是官方，权重归属另有上游
            verdictLine = `${meta.vendor}（转售）`;
            basisLine = `${channel.label}：官方渠道转售第三方额度 / 权重`;
        } else {
            basisLine = '未收录该模型';
        }
    } else if (route.verdict === 'platform') {
        if (meta && meta.vendor) {
            // 渠道官方，但上游形态查不到依据：直转/自部署都未证
            verdictLine = `${meta.vendor}（上游未证）`;
            basisLine = `${channel.label}：渠道官方，直转/自部署未证${route.source === 'channel' ? '（渠道默认）' : ''}`;
        } else {
            basisLine = '未收录该模型';
        }
    } else {
        basisLine = route.reason || '未收录该模型';
    }
    return { verdictLine, basisLine, unknown: verdictLine === '无法确认', meta, route, weight: weightClassOf(meta) };
}
