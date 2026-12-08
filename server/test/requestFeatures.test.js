import test from 'node:test';
import assert from 'node:assert/strict';
import { requestNeedsImages } from '../src/requestFeatures.js';

/**
 * 带图识别：只认 content part 的 type，正文关键词不算。
 * 这个判定决定「要不要只选视觉渠道」，假阳性会把纯文本请求也筛掉无视觉渠道。
 */

test('带图识别：三种图片块写法都能认出', () => {
    const imageUrl = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,x' } }] }] };
    assert.equal(requestNeedsImages(imageUrl), true);

    const inputImage = { messages: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] }] };
    assert.equal(requestNeedsImages(inputImage), true);

    const anthropic = { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }] }] };
    assert.equal(requestNeedsImages(anthropic), true);
});

test('带图识别：正文里出现 data:image 不算图片输入', () => {
    const body = {
        messages: [{
            role: 'user',
            content: [{ type: 'text', text: '<img src="data:image/png;base64,iVBORw0KGgo=" />' }]
        }]
    };
    assert.equal(requestNeedsImages(body), false);
});

test('带图识别：工具消息里的图片也算，字符串 content 与空请求不算', () => {
    assert.equal(requestNeedsImages({ messages: [{ role: 'tool', content: [{ type: 'image_url', image_url: 'x' }] }] }), true);
    assert.equal(requestNeedsImages({ messages: [{ role: 'user', content: '你好' }] }), false);
    assert.equal(requestNeedsImages({}), false);
    assert.equal(requestNeedsImages(null), false);
});

test('带图识别：类型大小写不敏感', () => {
    const body = { messages: [{ role: 'user', content: [{ type: 'IMAGE_URL', image_url: 'x' }] }] };
    assert.equal(requestNeedsImages(body), true);
});

test('图片检测：content 里嵌套一层数组也能认出来', () => {
    // 原实现只看一层，content: [[{type:'image_url'}]] 会漏判 → 带图请求被路由到无视觉渠道
    assert.equal(requestNeedsImages({ messages: [{ role: 'user', content: [[{ type: 'image_url', image_url: { url: 'x' } }]] }] }), true);
    assert.equal(requestNeedsImages({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }), true);
    assert.equal(requestNeedsImages({ messages: [{ role: 'user', content: [[{ type: 'text', text: 'hi' }]] }] }), false);
});

test('图片检测：极深嵌套不爆栈（外部输入，原来是递归）', () => {
    // 原实现是递归扫 content；JSON.parse 能解析几十万层嵌套数组，
    // 递归会抛 RangeError，整个请求 500。改成迭代 + 深度上限后按「不是图片块」收尾。
    const depth = 200000;
    let content = [{ type: 'text', text: 'hi' }];
    for (let index = 0; index < depth; index += 1) {
        content = [content];
    }
    assert.equal(requestNeedsImages({ messages: [{ role: 'user', content }] }), false);
    // 浅层嵌套里的图片块仍然认得出（深度上限不误伤正常写法）
    assert.equal(requestNeedsImages({ messages: [{ role: 'user', content: [[{ type: 'image_url', image_url: { url: 'x' } }]] }] }), true);
});
