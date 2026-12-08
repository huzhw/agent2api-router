/**
 * 请求特征识别：从 OpenAI 兼容请求体里判断这一轮请求需要哪些输入能力。
 *
 * 只认 content part 的 type，不做正文关键词匹配 —— 消息正文里贴的代码
 * （比如 React 的 `src="data:image/png;base64,..."`）不能当成图片输入，
 * 否则带图判断会假阳性，把纯文本请求也筛进「只能走视觉渠道」。
 */

/** 图片内容块类型：OpenAI chat（image_url）/ Responses（input_image）/ Anthropic（image）三种写法都收。 */
const IMAGE_PART_TYPES = new Set(['image_url', 'input_image', 'image']);

/**
 * 这轮请求是否带图片输入。
 *
 * 扫全部角色的消息（含 tool 结果）：不同客户端把工具产出的截图放在哪条消息不一致，
 * 只看 user 会漏；误判的代价只是「多筛一次视觉能力」，不影响纯文本请求的选路。
 *
 * @param {object} body OpenAI 兼容的 chat/completions 请求体
 * @returns {boolean} true = 本轮需要能处理图片的渠道
 */
export function requestNeedsImages(body) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    for (const message of messages) {
        if (contentHasImagePart(message?.content)) {
            return true;
        }
    }
    return false;
}

/**
 * content 数组里是否出现图片块。
 * content 是字符串、对象或其它形状时一律跳过（不是图片输入的标准写法）。
 *
 * 遍历用显式栈而不是递归：请求体是外部输入，content 能被塞成几十万层嵌套数组
 * （JSON.parse 能解析这种结构），递归扫到那么深会爆栈（RangeError），
 * 整轮请求直接 500。改成迭代后栈深度不再跟着输入涨，超深分支按「不是图片块」跳过。
 */
function contentHasImagePart(content) {
    if (!Array.isArray(content)) {
        return false;
    }
    // 嵌套上限：标准写法只嵌套一层（content: [[{ type: 'image_url', … }]]），
    // 留到 64 层已经远超任何真实客户端的写法；再深的内容块按「不是图片输入」跳过 ——
    // 既不爆栈，也不会对异常结构做无上限遍历。
    const MAX_DEPTH = 64;
    const stack = [{ list: content, depth: 0 }];
    while (stack.length > 0) {
        const { list, depth } = stack.pop();
        for (const part of list) {
            const type = typeof part?.type === 'string' ? part.type.toLowerCase() : '';
            if (IMAGE_PART_TYPES.has(type)) {
                return true;
            }
            // 嵌套一层：content: [[{ type: 'image_url', … }]] 这类写法原会漏判，
            // 带图请求被路由到无视觉渠道 → 上游 400 原样透传（2026-12-07 审查 P3-4）
            if (Array.isArray(part) && depth < MAX_DEPTH) {
                stack.push({ list: part, depth: depth + 1 });
            }
        }
    }
    return false;
}
