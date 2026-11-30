/**
 * 权重判定合成层：渠道知识库（channelMeta.js）× 模型知识库（modelMeta.js）→「精度判定」列文案。
 * 两个知识库只管事实，判定口径集中在这里；模型目录与模型档位两页共用，不分叉。
 */
import { lookupModelMeta, officialLabel } from '../../shared/modelMeta.js';
import { lookupChannelMeta, isSuspectModel } from '../../shared/channelMeta.js';

/**
 * 判定该中转给的是不是这个模型厂牌的官方原版权重，成立就点名厂牌（GLM官方（智谱））；
 * 渠道未收录 / 非官方转发 / 存疑模型 / 模型未收录一律「无法确认」，附一句依据。
 * 依据是渠道形态 + 公开资料，非实测权重比对；meta 一并带回，供悬停看版本映射与官方口径。
 */
export function verdictOf(providerId, modelId) {
    const channel = lookupChannelMeta(providerId);
    const meta = lookupModelMeta(modelId);
    let verdictLine = '无法确认';
    let basisLine = '';
    if (channel === null) {
        // 渠道没收录情报，无从判定
        basisLine = '渠道未收录';
    } else if (channel.relay !== 'official') {
        // 非官方转发：消费端转API / 黑箱 / 平台自接，权重无证据
        basisLine = `${channel.label} · 无权重证据`;
    } else if (isSuspectModel(channel, modelId)) {
        // 官方渠道上挂的第三方 / 未见托管记录模型，不硬判原版
        basisLine = '该渠道未见此模型托管记录';
    } else if (meta && meta.vendor) {
        // 官方转发渠道 + 模型有厂牌归属：给到的就是厂牌原版权重，点名厂牌
        verdictLine = officialLabel(meta.vendor);
        basisLine = `${channel.label}直转`;
    } else {
        // 官方渠道但知识库未收录该模型，点不出厂牌
        basisLine = '知识库未收录';
    }
    return { verdictLine, basisLine, unknown: verdictLine === '无法确认', meta };
}
