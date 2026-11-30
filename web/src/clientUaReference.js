/**
 * 渠道客户端 UA 参考表（只读，页面不提供任何编辑）。
 *
 * 数据来源：网关（desktop-tauri）已部署的提供商 WASM 插件二进制实测扒包
 * （2026-11-30，目录 C:\Users\Administrator\.agent2api\plugins），个别条目
 * 辅以插件源码仓库 / 网关预置卡核对。上游改客户端版本就会过时，真正对上游
 * 报什么身份由网关的账号级设置决定，本表只做对照参考。
 *
 * 字段：channel=网关渠道 provider id；ua=官方客户端 User-Agent（<版本> 表示
 * 运行时拼接的占位）；extra=配套身份请求头；note=补充说明。
 * 标「待补」的条目 = 二进制里没拼出完整字面量，等插件源码核对后回填。
 */
export const CLIENT_UA_REFERENCE = [
    {
        channel: 'autoclaw',
        label: 'AutoClaw 国内版',
        ua: 'AutoClaw/2.2.0 (win-x64)',
        extra: 'X-Auth-Appid / X-Auth-TimeStamp / X-Auth-Sign / X-Trace-Id',
        note: '抓自 agent2api-wasm-autoclaw 插件'
    },
    {
        channel: 'autoclaw-intl',
        label: 'AutoClaw 国际版',
        ua: 'AutoClaw/2.2.0 (win-x64)',
        extra: 'X-Auth-Appid / X-Auth-TimeStamp / X-Auth-Sign / X-Trace-Id',
        note: '与国内版同一套身份，另带 OpenAI SDK 的 X-Stainless-* 头'
    },
    {
        channel: 'officeace',
        label: 'OfficeAce 果办',
        ua: '（待补：插件源码核对中）',
        extra: 'x-sdk-date / x-security-token / x-project-id',
        note: '华为云 AK/SK 签名体系，UA 运行时拼接，二进制未见完整字面量'
    },
    {
        channel: 'atomcode',
        label: 'AtomCode',
        ua: '（待补：AtomCode + 版本拼接）',
        extra: '—',
        note: '二进制里只有品牌词与 user-agent 键名相邻，未见版本段'
    },
    {
        channel: 'lobsterai',
        label: 'LobsterAI',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) LobsterAI/<版本> Chrome/<版本> Electron/<版本> Safari/537.36',
        extra: 'x-lobsterai-*',
        note: 'Electron 浏览器形态，版本运行时拼接（实测含 1.1.0 段）'
    },
    {
        channel: 'raccoon',
        label: 'Raccoon',
        ua: 'AsyncOpenAI/Python 2.8.0',
        extra: 'X-Stainless-Lang=python / X-Stainless-Package-Version / X-Stainless-OS',
        note: 'Python OpenAI SDK 形态'
    },
    {
        channel: 'accio-cn',
        label: 'Accio 国内',
        ua: 'agent2api-accio/3.3.0',
        extra: 'x-language / x-platform / x-app-version / x-package-region=CN',
        note: '抓自 agent2api-wasm-accio-cn 插件'
    },
    {
        channel: 'accio',
        label: 'Accio 国际',
        ua: 'agent2api-accio/3.3.0',
        extra: 'x-language / x-platform / x-app-version / x-package-region=GLOBAL',
        note: '与国内版同一套，region 头取值不同'
    },
    {
        channel: 'codearts',
        label: 'CodeArts',
        ua: '（待补：Vscode_ 开头拼接）',
        extra: 'supported_client=VSCODE / SDK-HMAC-SHA256 签名',
        note: '华为云码上体系，二进制里见过 Vscode_ 前缀与 VSCODE 客户端参数'
    },
    {
        channel: 'qoder',
        label: 'Qoder',
        ua: 'qoder-local-proxy',
        extra: 'Cosy-ClientType',
        note: ''
    },
    {
        channel: 'monkeycode',
        label: 'MonkeyCode',
        ua: 'monkeycode-local-proxy',
        extra: '—',
        note: '网关固定任务链（签到 / 领取）也用这个身份'
    },
    {
        channel: 'loomy',
        label: 'Loomy',
        ua: 'Loomy|Desktop|Electron|<os>',
        extra: '—',
        note: '竖线分段，版本 1.0.0'
    },
    {
        channel: 'clinepass',
        label: 'Cline Pass',
        ua: 'Cline/3.0.62',
        extra: 'X-Title / X-Client-Type=cline-sdk / X-Client-Version / X-Platform / X-Core-Version / HTTP-Referer',
        note: '来源：网关 Cline Pass 预置卡（与 providers/cline 默认头同一套）'
    },
    {
        channel: 'dumate',
        label: 'Dumate',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        extra: 'X-Dumate-Client-Type=web / Referer / Origin',
        note: '浏览器形态'
    },
    {
        channel: 'kuku',
        label: 'KuKu',
        ua: 'genflow;1.6.5;PC;PC-Windows;10.0.26200;GenFlowPro',
        extra: 'Referer / Origin',
        note: '分号分段风格'
    },
    {
        channel: 'catpaw',
        label: 'CatPaw',
        ua: '（待补）',
        extra: 'CATX_APP / toolVersion=2.0.2',
        note: '二进制里见过版本与 CATX 系标识，未见完整 UA 字面量'
    },
    {
        channel: 'modelscope',
        label: 'ModelScope',
        ua: '（待补）',
        extra: '—',
        note: ''
    }
];
