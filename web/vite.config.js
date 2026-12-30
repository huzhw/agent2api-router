import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

/**
 * 前端构建配置：产物进 web/dist，由后端 Fastify 静态托管；
 * dev 模式把接口代理到后端 18796。
 *
 * 三个入口（多页）：
 * - index.html = 管理台（App.vue 整套外壳与菜单）；
 * - screen.html = 监控大屏（独立页，不加载 App.vue，也不进任何菜单）；
 * - chain-screen.html = 链路大屏（只放实时链路与可用渠道，点击链路看当日换号明细）。
 * 产物分别在 dist/index.html、dist/screen.html 与 dist/chain-screen.html，后端按文件路径直接命中。
 */
export default defineConfig({
    plugins: [vue()],
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        rollupOptions: {
            input: {
                main: 'index.html',
                screen: 'screen.html',
                'chain-screen': 'chain-screen.html'
            }
        }
    },
    server: {
        port: 5180,
        proxy: {
            '/api': 'http://127.0.0.1:18796',
            '/healthz': 'http://127.0.0.1:18796'
        }
    }
});